import { useEffect, useState } from 'react'
import { GEMINI_SOURCE_MEDIA_CREDENTIAL_ID, VERTEX_VEO_MODEL, supportsGoogleMediaEndpoint, validVertexProject, type GoogleMediaSource, type MediaModelKind } from '../../../../contracts/effective-media-models'
import { useT } from '../../i18n'
import { KlsSelect } from './model-shared'
import styles from './settings.module.css'

type Entry = { id: string; name: string; provider: string; baseUrl?: string }
export type GeminiSourceInfo = { loggedIn: boolean; apiBase: string; apiKeyMasked: string }

export function resolveGoogleMediaBindingView(params: {
  source: GoogleMediaSource
  model: string
  rows: Entry[]
  geminiSource: GeminiSourceInfo
  credentialId: string
  savedCredentialId: string
  t: (key: string) => string
}) {
  const vertex = params.source === 'vertex'
  const geminiSourceEligible = !vertex
    && params.geminiSource.loggedIn
    && supportsGoogleMediaEndpoint('gemini', params.model, params.geminiSource.apiBase)
  const geminiSourceCustomBase = !vertex && params.geminiSource.loggedIn && !geminiSourceEligible
  const eligible = params.rows.filter(row => supportsGoogleMediaEndpoint(params.source, params.model, row.baseUrl))
  const sourceOptionLabel = params.geminiSource.apiKeyMasked
    ? params.t('google_media_source_gemini_option_masked').replace('{masked}', params.geminiSource.apiKeyMasked)
    : params.t('google_media_source_gemini_option')
  const selectableOptions = [
    ...(geminiSourceEligible ? [{ value: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID, label: sourceOptionLabel }] : []),
    ...eligible.map(row => ({ value: row.id, label: row.name || row.id })),
  ]
  const selected = selectableOptions.some(item => item.value === params.credentialId) ? params.credentialId : ''
  const boundToStandaloneGemini = !vertex && params.savedCredentialId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID
  return {
    geminiSourceEligible,
    geminiSourceCustomBase,
    selectableOptions,
    selected,
    standaloneBoundActive: boundToStandaloneGemini && geminiSourceEligible && selected === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
    standaloneBoundSignedOut: boundToStandaloneGemini && !params.geminiSource.loggedIn,
    standaloneBoundCustomBase: boundToStandaloneGemini && geminiSourceCustomBase,
  }
}

export function GoogleMediaBinding({ source, kind, id, model, pending }: {
  source: GoogleMediaSource; kind: MediaModelKind; id: string; model: string; pending: boolean
}) {
  const t = useT()
  const veo = model === VERTEX_VEO_MODEL
  const vertex = source === 'vertex'
  const [rows, setRows] = useState<Entry[]>([])
  const [geminiSource, setGeminiSource] = useState<GeminiSourceInfo>({ loggedIn: false, apiBase: '', apiKeyMasked: '' })
  const [credentialId, setCredential] = useState('')
  const [savedCredentialId, setSavedCredential] = useState('')
  const [project, setProject] = useState('')
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'failed'>('loading')
  const api = (window as any).klaus.settings[kind + 'Gen']
  useEffect(() => {
    let disposed = false
    const geminiAuth = (window as any).klaus?.geminiAuth
    const geminiStatusPromise = source === 'gemini' && typeof geminiAuth?.status === 'function'
      ? geminiAuth.status().catch(() => ({ loggedIn: false }))
      : Promise.resolve(null)
    void Promise.all([(window as any).klaus.settings.models.list(), api.get(source), geminiStatusPromise]).then(([choices, config, rawGemini]) => {
      if (disposed) return
      if (!Array.isArray(choices) || config?.error) throw new Error('Invalid model settings')
      const matches = choices.filter((row: Entry) => row.provider === source)
      const gInfo: GeminiSourceInfo = source === 'gemini' && rawGemini && typeof rawGemini === 'object'
        ? {
            loggedIn: rawGemini.loggedIn === true,
            apiBase: typeof rawGemini.apiBase === 'string' ? rawGemini.apiBase : '',
            apiKeyMasked: typeof rawGemini.apiKeyMasked === 'string' ? rawGemini.apiKeyMasked : '',
          }
        : { loggedIn: false, apiBase: '', apiKeyMasked: '' }
      const savedId = typeof config.credentialId === 'string' ? config.credentialId : ''
      const geminiOptionEligible = source === 'gemini' && gInfo.loggedIn && supportsGoogleMediaEndpoint('gemini', model, gInfo.apiBase)
      setRows(matches)
      setGeminiSource(gInfo)
      setSavedCredential(savedId)
      setCredential(
        (savedId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID && geminiOptionEligible)
          || matches.some(row => row.id === savedId)
          ? savedId
          : '',
      )
      setProject(config.projectId ?? '')
      setStatus('ready')
    }).catch(() => { if (!disposed) setStatus('failed') })
    return () => { disposed = true }
  }, [api, source, kind])
  const {
    selectableOptions,
    selected,
    standaloneBoundActive,
    standaloneBoundSignedOut,
    standaloneBoundCustomBase,
  } = resolveGoogleMediaBindingView({ source, model, rows, geminiSource, credentialId, savedCredentialId, t })
  const items = [{ value: '', label: t('google_media_choose'), disabled: true }, ...selectableOptions]
  const invalid = vertex && !validVertexProject(project.trim())
  const busy = status === 'saving' || status === 'loading' || pending
  const save = async () => {
    setStatus('saving')
    try {
      const result = await api.set({ source, credentialId, ...(vertex ? { projectId: project.trim() } : {}) })
      if (!result?.ok) throw new Error('Binding rejected')
      setSavedCredential(credentialId)
      setStatus('saved')
      window.dispatchEvent(new Event('klaus:models-changed'))
    } catch { setStatus('failed') }
  }
  return <div className={styles['pref-card']} data-google-media={source}>
    <div className="pref-row">
      <div className={styles['pref-row-label']} id={id + '-binding-label'}>{t('google_media_binding')}</div>
      <KlsSelect id={id + '-binding'} className={'kls-select ' + styles['model-tier-select']} labelId={id + '-binding-label'}
        items={items} bindKey={JSON.stringify([items, selected, busy])} value={selected} disabled={busy || !selectableOptions.length}
        onChange={value => { setCredential(value); setStatus('ready') }} />
    </div>
    {vertex && <label className="pref-row">{t('google_media_project')}
      <input className="form-input" value={project} maxLength={30} disabled={busy} spellCheck={false} autoComplete="off"
        onChange={e => { setProject(e.target.value); setStatus('ready') }} />
    </label>}
    <div className="pref-row">
      <div className={styles['pref-row-text']}>
        <p className="card-meta">{t(vertex ? 'google_media_help' : 'google_media_help_gemini')} {vertex ? t('google_media_vertex') : t('google_media_gemini')} {vertex && t(veo ? 'google_media_veo' : 'google_media_global')} {vertex && kind === 'music' && t('google_media_preview')} {kind === 'audio' && t('google_media_speech')} {!veo && kind === 'video' && t('google_media_omni')}</p>
        {standaloneBoundActive && <p className="card-meta" data-google-media-status="source-active">{t('google_media_source_gemini_active')}</p>}
        {standaloneBoundSignedOut && <p role="alert" data-google-media-status="source-unconfigured">{t('google_media_source_gemini_unconfigured')}</p>}
        {standaloneBoundCustomBase && <p role="alert" data-google-media-status="source-custom-base">{t('google_media_source_gemini_custom_base')}</p>}
        {invalid && project && <p role="alert">{t('google_media_invalid_project')}</p>}
        {status === 'failed' && <p role="alert">{t('settings_failed')}</p>}
      </div>
      <button type="button" className="btn-sm" disabled={busy || !selected || invalid || status === 'saved'} onClick={() => void save()}>{t(status === 'saved' ? 'saved' : status === 'saving' ? 'saving' : 'save')}</button>
    </div>
  </div>
}
