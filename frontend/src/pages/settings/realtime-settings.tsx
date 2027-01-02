import { useEffect, useRef, useState } from 'react';
import { CODEX_REALTIME_SOURCE_ID, type PetRealtimeOptions, type PetRealtimeProtocol } from '../../../../contracts/desktop-pet-voice';
import type { DesktopPetApi } from '../../../bridge/pet-api';
import { useT } from '../../i18n';
import { KlsSelect, ModelSourceSelect } from './model-shared';
import { petMessages } from '../../pets/messages';
import { petVoiceError } from '../../pets/voice-errors';
import { isRealtimeCapableSubscription, QODER_REALTIME_SOURCE_ID, realtimeSettingsPlan, realtimeSourceKind, realtimeSubscriptionItems, ZHIPU_REALTIME_SOURCE_ID } from './realtime-settings-model';
import styles from './settings.module.css';

const sourceApi = () => (window as unknown as { klaus?: { settings?: { kv?: { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> } } } }).klaus?.settings;
const desktopPetApi = (): Pick<DesktopPetApi, 'realtimeOptions'> | undefined => {
  const w = window as unknown as {
    klaus?: { desktopPet?: Pick<DesktopPetApi, 'realtimeOptions'> };
    klausPet?: Pick<DesktopPetApi, 'realtimeOptions'>;
  };
  return w.klaus?.desktopPet ?? w.klausPet;
};
const NO_OPTIONS: PetRealtimeOptions = { available: false, sourceId: '', protocol: 'public', transcriptSource: 'peer', voices: [] };
const REALTIME_OPTIONS_TIMEOUT_MS = 20_000;
const REALTIME_PROTOCOLS = new Set<PetRealtimeProtocol>(['v1', 'frameless', 'public', 'qoder', 'multimodal']);
/** Per-subscription voice preference key; the historical Codex key keeps its name. */
const realtimeVoiceKey = (sourceId: string) => `desktop_pet.realtime_voice.${sourceId.startsWith('subscription:') ? sourceId.slice('subscription:'.length) : 'codex'}`;

export function normalizeRealtimeOptions(value: unknown, fallbackSourceId: string): PetRealtimeOptions | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const sourceId = typeof raw.sourceId === 'string' && raw.sourceId ? raw.sourceId : fallbackSourceId;
  const protocol = typeof raw.protocol === 'string' && REALTIME_PROTOCOLS.has(raw.protocol as PetRealtimeProtocol)
    ? raw.protocol as PetRealtimeProtocol
    : sourceId === CODEX_REALTIME_SOURCE_ID ? 'frameless' : 'public';
  const transcriptSource = raw.transcriptSource === 'engine' || raw.transcriptSource === 'peer'
    ? raw.transcriptSource
    : sourceId === CODEX_REALTIME_SOURCE_ID ? 'engine' : 'peer';
  const voices = Array.isArray(raw.voices) ? raw.voices.filter((voice): voice is string => typeof voice === 'string') : [];
  return {
    available: raw.available === true,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    sourceId,
    protocol,
    transcriptSource,
    voices,
    ...(typeof raw.defaultVoice === 'string' ? { defaultVoice: raw.defaultVoice } : {}),
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ...(typeof raw.targetSessionId === 'string' ? { targetSessionId: raw.targetSessionId } : {}),
  };
}

export function realtimeUnavailableNotice(reason: string | undefined, language: 'en' | 'zh'): { text: string; retryable: boolean } {
  const m = petMessages(language);
  const raw = reason || '';
  if (/expir|re-?login|re-?sign.?in|sign in again/i.test(raw)) {
    return { text: m.realtimeSignInExpired, retryable: false };
  }
  if (/sign.?in|authenticat|credential|logged.?in|unauthoriz/i.test(raw)) {
    return { text: m.realtimeSignInRequired, retryable: false };
  }
  return {
    text: petVoiceError(raw || 'realtime-source-unsupported', language),
    retryable: /unavailable|timeout|timed out|network|connect/i.test(raw),
  };
}

// Realtime source and voice preferences persist as soon as a pick is made. A
// source that is not signed in keeps the previous preference until signing in
// makes it usable, so picking it only surfaces the sign-in notice.
export function RealtimeSettings({ language, optionsTimeoutMs = REALTIME_OPTIONS_TIMEOUT_MS }: { language: 'en' | 'zh'; optionsTimeoutMs?: number }) {
  const m = petMessages(language);
  const t = useT();
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [initNonce, setInitNonce] = useState(0);
  const [selected, setSelected] = useState('');
  const [savedProvider, setSavedProvider] = useState<string | null>(null);
  const [voice, setVoice] = useState('');
  const [voiceTouched, setVoiceTouched] = useState(false);
  const [subscriptionVoice, setSubscriptionVoice] = useState('');
  const [options, setOptions] = useState<PetRealtimeOptions | null>(null);
  const [optionsSource, setOptionsSource] = useState('');
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [optionsError, setOptionsError] = useState('');
  const [optionsNonce, setOptionsNonce] = useState(0);
  const [saveError, setSaveError] = useState('');
  const [pending, setPending] = useState(false);
  const [saveNonce, setSaveNonce] = useState(0);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const failedSaveKeyRef = useRef('');
  const selectedRef = useRef(selected);
  const savedProviderRef = useRef(savedProvider);
  const subscriptionVoiceRef = useRef(subscriptionVoice);
  selectedRef.current = selected;
  savedProviderRef.current = savedProvider;
  subscriptionVoiceRef.current = subscriptionVoice;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let live = true;
    setLoaded(false);
    setLoadFailed(false);
    void (async () => {
      try {
        const kv = sourceApi()?.kv;
        if (!kv) throw new Error('settings-unavailable');
        const id = await kv.get('desktop_pet.realtime_provider');
        const provider = typeof id === 'string' ? id : '';
        const configuredVoice = provider ? await kv.get(realtimeVoiceKey(provider)) : '';
        if (!live) return;
        setSelected(provider);
        setSavedProvider(provider);
        setSubscriptionVoice(typeof configuredVoice === 'string' ? configuredVoice : '');
      } catch {
        if (live) setLoadFailed(true);
      } finally {
        if (live) setLoaded(true);
      }
    })();
    return () => { live = false; };
  }, [initNonce]);

  useEffect(() => {
    const onExternalSettingsChange = () => {
      if (savingRef.current) return;
      const kv = sourceApi()?.kv;
      if (!kv) return;
      void (async () => {
        const id = await kv.get('desktop_pet.realtime_provider');
        const provider = typeof id === 'string' ? id : '';
        const configuredVoice = provider ? await kv.get(realtimeVoiceKey(provider)) : '';
        const nextVoice = typeof configuredVoice === 'string' ? configuredVoice : '';
        if (!mountedRef.current || savingRef.current) return;
        if (provider !== savedProviderRef.current) {
          setSavedProvider(provider);
          if (selectedRef.current !== provider) {
            setSelected(provider);
            setVoiceTouched(false);
          }
        }
        if (nextVoice !== subscriptionVoiceRef.current) {
          setSubscriptionVoice(nextVoice);
        }
      })().catch(() => {});
    };
    const onAuthChanged = () => {
      if (isRealtimeCapableSubscription(selectedRef.current)) {
        setOptionsNonce(nonce => nonce + 1);
      }
    };
    window.addEventListener('klaus:realtime-settings-changed', onExternalSettingsChange);
    window.addEventListener('klaus:auth-mode-changed', onAuthChanged);
    return () => {
      window.removeEventListener('klaus:realtime-settings-changed', onExternalSettingsChange);
      window.removeEventListener('klaus:auth-mode-changed', onAuthChanged);
    };
  }, []);

  useEffect(() => {
    if (!loaded) return;
    setOptions(null);
    setOptionsSource('');
    setOptionsError('');
    setSaveError('');
    if (!isRealtimeCapableSubscription(selected)) {
      setLoadingOptions(false);
      return;
    }
    let live = true;
    let settled = false;
    setLoadingOptions(true);
    const timeoutId = setTimeout(() => {
      if (!live || settled) return;
      settled = true;
      setOptionsError(petMessages(language).realtimeLoadTimeout);
      setLoadingOptions(false);
    }, Math.max(1, optionsTimeoutMs));
    const realtimeApi = desktopPetApi();
    if (!realtimeApi?.realtimeOptions) {
      clearTimeout(timeoutId);
      setOptionsError(petMessages(language).realtimeLoadError);
      setLoadingOptions(false);
      return;
    }
    void realtimeApi.realtimeOptions(selected).then(value => {
      if (!live || settled) return;
      settled = true;
      clearTimeout(timeoutId);
      const normalized = normalizeRealtimeOptions(value, selected);
      if (!normalized) {
        setOptionsError(petMessages(language).realtimeLoadError);
        return;
      }
      setOptions(normalized);
      setOptionsSource(selected);
    }).catch(error => {
      if (!live || settled) return;
      settled = true;
      clearTimeout(timeoutId);
      setOptionsError(petVoiceError(error, language));
    }).finally(() => {
      clearTimeout(timeoutId);
      if (live) setLoadingOptions(false);
    });
    void sourceApi()?.kv?.get(realtimeVoiceKey(selected)).then((value: unknown) => {
      if (live) setSubscriptionVoice(typeof value === 'string' ? value : '');
    }).catch(() => {});
    return () => {
      live = false;
      clearTimeout(timeoutId);
    };
  }, [loaded, selected, language, optionsNonce, optionsTimeoutMs]);

  // The saved voice seeds the picker; a voice this source no longer offers
  // shows as that source's default until the next pick writes it back.
  useEffect(() => {
    if (!options || optionsSource !== selected) return;
    setVoice(options.voices.includes(subscriptionVoice) ? subscriptionVoice : options.defaultVoice ?? '');
  }, [options, optionsSource, selected, subscriptionVoice]);

  const sourceDirty = savedProvider !== null && selected !== savedProvider;
  const voiceDirty = voiceTouched && voice !== subscriptionVoice;
  const loadedOptions = options && optionsSource === selected ? options : null;
  const effectiveVoice = loadedOptions ? (loadedOptions.voices.includes(voice) ? voice : loadedOptions.defaultVoice ?? '') : '';
  const saveAttemptKey = JSON.stringify([selected, effectiveVoice, saveNonce]);

  useEffect(() => {
    if (!loaded || pending || savedProvider === null || (!sourceDirty && !voiceDirty)) return;
    if (selected !== '' && (!loadedOptions || loadingOptions || loadedOptions.available === false)) return;
    if (failedSaveKeyRef.current === saveAttemptKey) return;
    const planOptions = loadedOptions ?? NO_OPTIONS;
    savingRef.current = true;
    setPending(true);
    setSaveError('');
    void (async () => {
      try {
        const kv = sourceApi()?.kv;
        if (!kv) throw new Error('settings-unavailable');
        const plan = realtimeSettingsPlan({ selected, options: planOptions, sources: [], model: '', voice: effectiveVoice, transcription: '' });
        if (plan.subscriptionVoice && (voiceDirty || sourceDirty)) {
          const result = await kv.set(realtimeVoiceKey(selected), plan.subscriptionVoice) as { ok?: boolean; error?: string } | null;
          if (result?.ok === false || result?.error) throw new Error(result.error || m.realtimeSaveError);
          if (mountedRef.current) setSubscriptionVoice(plan.subscriptionVoice);
        }
        if (sourceDirty) {
          const result = await kv.set('desktop_pet.realtime_provider', plan.providerPreference) as { ok?: boolean; error?: string } | null;
          if (result?.ok === false || result?.error) throw new Error(result.error || m.realtimeSaveError);
          if (mountedRef.current) setSavedProvider(plan.providerPreference);
        }
        failedSaveKeyRef.current = '';
        if (mountedRef.current) setVoiceTouched(false);
        window.dispatchEvent(new Event('klaus:models-changed'));
      } catch (error) {
        failedSaveKeyRef.current = saveAttemptKey;
        const code = error instanceof Error ? error.message : String(error);
        if (mountedRef.current) {
          setSaveError(code === 'model-required' || code === 'source-unavailable'
            ? m.realtimeModelRequired
            : code === 'voice-unavailable'
              ? m.realtimeVoiceUnavailable
              : code === 'source-changed'
                ? m.realtimeUnsupportedSource
                : code === m.realtimeSaveError
                  ? m.realtimeSaveError
                  : petVoiceError(code, language));
        }
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setPending(false);
      }
    })();
  }, [loaded, pending, savedProvider, selected, voice, sourceDirty, voiceDirty, loadedOptions, loadingOptions, saveNonce, saveAttemptKey, language, m]);

  const subscription = realtimeSourceKind(selected) === 'subscription';
  const unavailable = loadedOptions && !loadedOptions.available ? realtimeUnavailableNotice(loadedOptions.reason, language) : null;
  const sourceItems = realtimeSubscriptionItems(selected, { disabled: m.realtimeCurrentSource, unsupported: m.realtimeUnsupportedSource }, id => id === CODEX_REALTIME_SOURCE_ID ? m.realtimeSubscriptionSource : id === ZHIPU_REALTIME_SOURCE_ID ? m.realtimeSubscriptionZhipu : id === QODER_REALTIME_SOURCE_ID ? m.realtimeSubscriptionQoder : id);
  const sourceBind = JSON.stringify([language, selected, pending]);
  const onSourceChange = (value: string) => {
    failedSaveKeyRef.current = '';
    setVoiceTouched(false);
    setSelected(value);
    setSaveNonce(nonce => nonce + 1);
  };
  const onVoiceChange = (value: string) => {
    failedSaveKeyRef.current = '';
    setVoice(value);
    setVoiceTouched(true);
    setSaveNonce(nonce => nonce + 1);
  };
  const retrySave = () => {
    failedSaveKeyRef.current = '';
    setSaveError('');
    setSaveNonce(nonce => nonce + 1);
  };

  return <section className="settings-section" aria-label={m.realtimeSettingsTitle} data-realtime-settings>
    <div className={styles['settings-section-heading']}>
      <div className="settings-section-title" id="realtime-source-label">{m.realtimeSettingsTitle}</div>
      <p className={styles['settings-section-hint']}>{m.realtimeSettingsDescription}</p>
    </div>
    {!loaded ? <p className={styles['settings-section-hint']} role="status">{m.realtimeLoading}</p> : loadFailed && savedProvider === null ? (
      <p className="card-meta" style={{ color: 'var(--danger)' }} role="alert">
        {m.realtimeLoadError}{' '}
        <button type="button" className="btn-sm" onClick={() => setInitNonce(nonce => nonce + 1)}>{m.retry}</button>
      </p>
    ) : <>
      {saveError && <p className="card-meta" style={{ color: 'var(--danger)' }} role="alert">
        {saveError}{' '}
        <button type="button" className="btn-sm" onClick={retrySave}>{m.retry}</button>
      </p>}
      {subscription && loadedOptions && loadedOptions.available !== false ? <div className={`${styles['pref-card']} ${styles['default-model-card']}`} data-realtime-card>
        <div className="pref-row">
          <div className={styles['pref-row-text']}>
            <div className={styles['pref-row-label']} id="realtime-source-row-label">{t('model_tiers_source')}</div>
          </div>
          <ModelSourceSelect id="realtime-source" labelId="realtime-source-row-label" bindKey={sourceBind} ariaLabel={m.realtimeSource} className={`kls-select ${styles['model-tier-select']}`} value={selected} disabled={pending} items={sourceItems} onChange={onSourceChange} />
        </div>
        <div className="pref-row">
          <div className={styles['pref-row-text']}>
            <div className={styles['pref-row-label']} id="realtime-model-label">{m.realtimeModel}</div>
          </div>
          <div id="realtime-model" data-realtime-model-static className={`${styles['model-tier-select']} ${styles['media-model-static']}`} aria-labelledby="realtime-model-label">{loadedOptions.model?.trim() || t('media_model_service_default')}</div>
        </div>
        {loadedOptions.voices.length > 0 && <div className="pref-row">
          <div className={styles['pref-row-text']}>
            <div className={styles['pref-row-label']} id="realtime-voice-label">{m.realtimeVoice}</div>
          </div>
          <KlsSelect id="realtime-voice" labelId="realtime-voice-label" bindKey={JSON.stringify([language, selected, voice, pending, loadedOptions.voices])} ariaLabel={m.realtimeVoice} className={`kls-select ${styles['model-tier-select']}`} value={voice} disabled={pending} items={loadedOptions.voices.map(item => ({ value: item, label: item }))} onChange={onVoiceChange} />
        </div>}
      </div> : <ModelSourceSelect id="realtime-source" labelId="realtime-source-label" bindKey={sourceBind} ariaLabel={m.realtimeSource} className="kls-select kls-select-block" value={selected} disabled={pending} items={sourceItems} onChange={onSourceChange} />}
      {loadingOptions && <p className={styles['settings-section-hint']} role="status">{m.realtimeLoading}</p>}
      {optionsError && <p className="card-meta" style={{ color: 'var(--danger)' }} role="alert">
        {optionsError}{' '}
        <button type="button" className="btn-sm" onClick={() => setOptionsNonce(nonce => nonce + 1)}>{m.retry}</button>
      </p>}
      {!loadingOptions && unavailable && <p className={styles['settings-section-hint']} role="status">
        {unavailable.text}
        {unavailable.retryable && <> <button type="button" className="btn-sm" onClick={() => setOptionsNonce(nonce => nonce + 1)}>{m.retry}</button></>}
      </p>}
      {subscription && <p className={styles['settings-section-hint']}>{m.realtimeSubscriptionDescription}</p>}
      {!selected && <p className={styles['settings-section-hint']}>{m.realtimeCurrentSourceHint}</p>}
      <p className={styles['settings-section-hint']} data-realtime-companion-voice-hint>{m.realtimeScreenCompanionVoiceNote}</p>
    </>}
  </section>;
}
