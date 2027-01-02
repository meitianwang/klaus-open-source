import { GOOGLE_MEDIA_MODELS, GOOGLE_MEDIA_SOURCES, isGeminiSourceMediaCredential, isGoogleMediaSource, supportsGoogleMediaEndpoint, validVertexProject, configuredMediaModel, mediaPreferenceFields, SUBSCRIPTION_MEDIA_MODELS, type EffectiveMediaModelCatalog, type EffectiveMediaModelOption, type MediaModelKind } from '../../contracts/effective-media-models';
import { providerCapabilities, type ProviderCapabilities } from '../../contracts/provider-capabilities';
import { ModelFeatureSettings, IMAGE_SELECTION_SOURCES, VIDEO_SELECTION_SOURCES, AUDIO_SELECTION_SOURCES, MUSIC_SELECTION_SOURCES } from './model-features';
import { object, string, type JsonObject } from './service-types';

/** Project only public model identities; account keys and endpoints never enter catalog rows. */
export async function mediaModelCatalog(kind: MediaModelKind, features: ModelFeatureSettings, deps: {
  models?: () => Promise<unknown[]>;
  sourceStatus?: (source: string) => Promise<unknown>;
  signedIn(source: string): Promise<boolean>;
  capabilities(source: string): Promise<ProviderCapabilities>;
  peekSignedIn?: (source: string) => boolean | undefined;
  peekCapabilities?: (source: string) => ProviderCapabilities | undefined;
}, options?: { localOnly?: boolean }): Promise<EffectiveMediaModelCatalog & { availability: Record<string, boolean>; config?: unknown }> {
  const localOnly = options?.localOnly === true;
  const stored = object(kind === 'image' ? features.getImageSelection() : kind === 'video' ? features.getVideoSelection() : kind === 'audio' ? features.getAudioSelection() : features.getMusicSelection());
  const selection = string(stored.selection);
  const sources = kind === 'image' ? IMAGE_SELECTION_SOURCES : kind === 'video' ? VIDEO_SELECTION_SOURCES : kind === 'audio' ? AUDIO_SELECTION_SOURCES : MUSIC_SELECTION_SOURCES;
  const availability: Record<string, boolean> = {};
  const optionsList: EffectiveMediaModelOption[] = [];
  const currentBySource: Record<string, EffectiveMediaModelCatalog['current']> = {};
  const appendGoogle = async () => {
    let entries: unknown[] | undefined;
    let geminiState: JsonObject | undefined;
    for (const source of GOOGLE_MEDIA_SOURCES) {
      const config = object(features.getMedia(kind, { source }));
      const modelId = configuredMediaModel(kind, source, config);
      const models: readonly string[] = GOOGLE_MEDIA_MODELS[kind][source];
      if (localOnly) {
        const known = source === 'gemini' && (!config.credentialId || isGeminiSourceMediaCredential(source, config.credentialId))
          ? deps.peekSignedIn?.('gemini')
          : undefined;
        const ready = known === true;
        availability[source] = models.includes(modelId) && ready;
        currentBySource[source] = { source, modelId };
        for (const id of models) {
          optionsList.push({ source, modelId: id, available: ready, ...(known !== undefined ? { connected: known } : {}), selectable: true });
        }
        if (!models.includes(modelId)) optionsList.push({ source, modelId, available: false, ...(known !== undefined ? { connected: false } : {}), selectable: false });
        continue;
      }
      const usesStandaloneGemini = source === 'gemini' && (!config.credentialId || isGeminiSourceMediaCredential(source, config.credentialId));
      if (usesStandaloneGemini) {
        if (!geminiState) {
          if (deps.sourceStatus) {
            geminiState = object(await deps.sourceStatus('gemini').catch(() => ({})));
          } else {
            geminiState = { loggedIn: await deps.signedIn('gemini').catch(() => false) };
          }
        }
      } else if (config.credentialId && !entries) {
        entries = await deps.models?.().catch(() => []) ?? [];
      }
      const connected = (id: string) => {
        if (usesStandaloneGemini) {
          const loggedIn = geminiState?.needsLogin !== true && geminiState?.needsReimport !== true
            && (geminiState?.loggedIn === true || geminiState?.logged_in === true || geminiState?.authenticated === true);
          return Boolean(loggedIn && supportsGoogleMediaEndpoint(source, id, geminiState?.apiBase));
        }
        return Boolean(config.credentialId && (source !== 'vertex' || validVertexProject(string(config.projectId)))
          && entries?.some(row => object(row).provider === source && object(row).id === config.credentialId
            && supportsGoogleMediaEndpoint(source, id, object(row).baseUrl)));
      };
      availability[source] = models.includes(modelId) && connected(modelId);
      currentBySource[source] = { source, modelId };
      for (const id of models) {
        const ready = connected(id);
        optionsList.push({ source, modelId: id, available: ready, connected: ready, selectable: true });
      }
      if (!models.includes(modelId)) optionsList.push({ source, modelId, available: false, connected: false, selectable: false });
    }
  };
  let current = { source: selection, modelId: '' };
  if (kind === 'music' || kind === 'image' || kind === 'video') {
    const registry = kind === 'image' ? SUBSCRIPTION_MEDIA_MODELS.image : kind === 'video' ? SUBSCRIPTION_MEDIA_MODELS.video : SUBSCRIPTION_MEDIA_MODELS.music;
    const registeredSources = Object.keys(registry);
    const rows = await Promise.all(['none', ...registeredSources].map(async source => {
      const known = source === 'none' ? true : localOnly ? deps.peekSignedIn?.(source) : await deps.signedIn(source);
      const models: readonly string[] = source === 'none' ? [''] : (registry as Record<string, readonly string[]>)[source]!;
      const saved = source === 'none' || !mediaPreferenceFields(kind, source) ? models[0]! : string(object(features.getMedia(kind, { source })).model) || models[0]!;
      return { source, known, models, saved };
    }));
    for (const { source, known, models, saved } of rows) {
      const ready = known === true;
      availability[source] = ready;
      currentBySource[source] = { source, modelId: saved };
      for (const modelId of models) {
        optionsList.push({ source, modelId, available: ready, selectable: true, ...(known !== undefined ? { connected: known } : {}) });
      }
      if (!models.some(model => model === saved)) {
        optionsList.push({ source, modelId: saved, available: false, selectable: false, ...(known !== undefined ? { connected: known } : {}) });
      }
    }
    await appendGoogle();
    current = currentBySource[selection] ?? { source: selection, modelId: '' };
    return { ok: true, selection, current, currentBySource, options: optionsList, availability };
  }
  // Each source probe is independent. Keep the source order for the returned
  // catalog, but do not make the page wait for one account/status request before
  // starting the next one.
  const rows = await Promise.all(sources.filter(source => !isGoogleMediaSource(source)).map(async source => {
    const config = object(features.getMedia(kind, { source }));
    const known = source === 'none' ? true : localOnly ? deps.peekSignedIn?.(source) : await deps.signedIn(source);
    const connected = known === true;
    const native = source === 'workbuddy' || source === 'qwenwork' || source === 'antigravity' || source === 'trae';
    let capabilities = native && localOnly ? (deps.peekCapabilities?.(source) ?? providerCapabilities({})) : providerCapabilities({});
    // Public local metadata keeps function-level choices stable before sign-in.
    if (!localOnly && native && (source === 'qwenwork' || connected || source === selection)) {
      try { capabilities = await deps.capabilities(source); } catch { /* Retain the saved identity when metadata cannot be read. */ }
    }
    const capability = capabilities[kind];
    const available = connected && (!native || capability.available);
    const modelId = native ? string(config.model) || capability.defaultModel || capability.models?.[0]?.id || '' : configuredMediaModel(kind, source, config);
    const sourceOptions: EffectiveMediaModelOption[] = [];
    const append = (saved: string, candidates: Array<{ id: string; label: string }>, ready: boolean) => {
      for (const model of candidates) sourceOptions.push({ source, modelId: model.id, label: model.label, available: ready });
      if (!candidates.some(model => model.id === saved)) sourceOptions.push({ source, modelId: saved, available: ready && !saved });
    };
    if (native) append(modelId, capability.models ?? [], available);
    else {
      const planModels: readonly string[] | undefined = kind === 'audio' && source === 'minimax' ? SUBSCRIPTION_MEDIA_MODELS.audio.minimax
        : kind === 'audio' && source === 'bailian' ? SUBSCRIPTION_MEDIA_MODELS.audio.bailian : undefined;
      if (planModels) {
        // Verified speech-plan routes follow the image/video/music contract:
        // they stay selectable and save their model before the account
        // connects, while `available` still reports readiness.
        append(modelId, planModels.map(id => ({ id, label: id })), available);
        for (const option of sourceOptions) if (option.source === source) {
          option.selectable = true;
          if (known !== undefined) option.connected = known;
        }
      }
      else sourceOptions.push({ source, modelId, available, ...(known !== undefined ? { connected: known } : {}) });
    }
    return { source, available, modelId, options: sourceOptions };
  }));
  for (const row of rows) {
    availability[row.source] = row.available;
    currentBySource[row.source] = { source: row.source, modelId: row.modelId };
    optionsList.push(...row.options);
    if (row.source === selection) current = { source: row.source, modelId: row.modelId };
  }
  await appendGoogle();
  current = currentBySource[selection] ?? current;
  if (!optionsList.some(option => option.source === current.source && option.modelId === current.modelId)) optionsList.push({ ...current, available: false });
  currentBySource[current.source] = current;
  return { ok: true, selection, current, currentBySource, options: optionsList, availability, ...(!isGoogleMediaSource(selection) && stored.config ? { config: stored.config as JsonObject } : {}) };
}
