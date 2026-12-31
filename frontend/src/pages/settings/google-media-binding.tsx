import { useEffect, useRef, useState, type ReactNode } from 'react'
import { GEMINI_SOURCE_MEDIA_CREDENTIAL_ID, VERTEX_VEO_MODEL, supportsGoogleMediaEndpoint, validVertexProject, type GoogleMediaSource, type MediaModelKind } from '../../../../contracts/effective-media-models'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import { KlsSelect } from './model-shared'
import { openModelSettings } from './shell'
import styles from './settings.module.css'

type Entry = { id: string; name: string; provider: string; baseUrl?: string }
export type GeminiSourceInfo = { loggedIn: boolean; apiBase: string; apiKeyMasked: string }

const VERTEX_AUTOSAVE_DEBOUNCE_MS = 450

export function resolveGoogleMediaBindingView(params: {
  source: GoogleMediaSource
  model: string
  rows: Entry[]
  geminiSource: GeminiSourceInfo
  credentialId: string
  savedCredentialId: string
  customPickerOpen?: boolean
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
  const customOptions = eligible.map(row => ({ value: row.id, label: row.name || row.id }))
  const selectableOptions = [
    ...(geminiSourceEligible ? [{ value: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID, label: sourceOptionLabel }] : []),
    ...customOptions,
  ]
  const usesStandaloneDefault = !vertex && (!params.savedCredentialId || params.savedCredentialId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID)
  const savedIsCustom = !vertex && Boolean(params.savedCredentialId) && params.savedCredentialId !== GEMINI_SOURCE_MEDIA_CREDENTIAL_ID
  const usingCustomEntry = savedIsCustom && customOptions.some(item => item.value === params.savedCredentialId)
  const missingCustomEntry = savedIsCustom && !usingCustomEntry

  const effectiveCredentialId = !vertex && !params.credentialId && usesStandaloneDefault && geminiSourceEligible
    ? GEMINI_SOURCE_MEDIA_CREDENTIAL_ID
    : params.credentialId
  const selected = selectableOptions.some(item => item.value === effectiveCredentialId) ? effectiveCredentialId : ''
  const standaloneBoundActive = usesStandaloneDefault && geminiSourceEligible && (selected === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID || !selected)
  const standaloneBoundSignedOut = usesStandaloneDefault && !params.geminiSource.loggedIn
  const standaloneBoundCustomBase = usesStandaloneDefault && geminiSourceCustomBase
  const showBindingRow = vertex || usingCustomEntry || missingCustomEntry || Boolean(params.customPickerOpen)

  return {
    geminiSourceEligible,
    geminiSourceCustomBase,
    customOptions,
    selectableOptions,
    selected,
    usesStandaloneDefault,
    usingCustomEntry,
    missingCustomEntry,
    standaloneBoundActive,
    standaloneBoundSignedOut,
    standaloneBoundCustomBase,
    showBindingRow,
  }
}

export function GoogleMediaBinding({ source, kind, id, model, pending, children }: {
  source: GoogleMediaSource; kind: MediaModelKind; id: string; model: string; pending: boolean; children?: ReactNode
}) {
  const t = useT()
  const veo = model === VERTEX_VEO_MODEL
  const vertex = source === 'vertex'
  const [rows, setRows] = useState<Entry[]>([])
  const [geminiSource, setGeminiSource] = useState<GeminiSourceInfo>({ loggedIn: false, apiBase: '', apiKeyMasked: '' })
  const [credentialId, setCredential] = useState('')
  const [savedCredentialId, setSavedCredential] = useState('')
  const [project, setProject] = useState('')
  const [savedProject, setSavedProject] = useState('')
  const [customPickerOpen, setCustomPickerOpen] = useState(false)
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'failed'>('loading')
  const api = (window as any).klaus.settings[kind + 'Gen']

  const saveSeqRef = useRef(0)
  const selfDispatchRef = useRef(false)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRef = useRef({
    credentialId: '',
    project: '',
    savedCredentialId: '',
    savedProject: '',
    status: 'loading' as 'loading' | 'ready' | 'saving' | 'saved' | 'failed',
  })
  latestRef.current = { credentialId, project, savedCredentialId, savedProject, status }

  useEffect(() => {
    let disposed = false
    const load = () => {
      if (selfDispatchRef.current) return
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
        const savedProj = typeof config.projectId === 'string' ? config.projectId : ''
        const geminiOptionEligible = source === 'gemini' && gInfo.loggedIn && supportsGoogleMediaEndpoint('gemini', model, gInfo.apiBase)
        setRows(matches)
        setGeminiSource(gInfo)
        setSavedCredential(savedId)
        setCredential(
          (savedId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID && geminiOptionEligible)
            || matches.some(row => row.id === savedId)
            ? savedId
            : (source === 'gemini' && !savedId && geminiOptionEligible ? GEMINI_SOURCE_MEDIA_CREDENTIAL_ID : ''),
        )
        setProject(savedProj)
        setSavedProject(savedProj)
        setStatus('ready')
      }).catch(() => { if (!disposed) setStatus('failed') })
    }
    load()
    window.addEventListener('klaus:models-changed', load)
    window.addEventListener('klaus:auth-mode-changed', load)
    return () => {
      disposed = true
      window.removeEventListener('klaus:models-changed', load)
      window.removeEventListener('klaus:auth-mode-changed', load)
    }
  }, [api, source, kind, model])

  const commitBinding = async (nextCredentialId: string, nextProject: string) => {
    const trimmedProject = nextProject.trim()
    if (vertex) {
      if (!nextCredentialId || !validVertexProject(trimmedProject)) return
      if (nextCredentialId === latestRef.current.savedCredentialId && trimmedProject === latestRef.current.savedProject) return
    }
    const seq = ++saveSeqRef.current
    setStatus('saving')
    try {
      const payload = vertex
        ? { source, credentialId: nextCredentialId, projectId: trimmedProject }
        : { source, credentialId: nextCredentialId }
      const result = await api.set(payload)
      if (!result?.ok) throw new Error('Binding rejected')
      if (seq !== saveSeqRef.current) return
      setSavedCredential(nextCredentialId)
      if (vertex) setSavedProject(trimmedProject)
      if (!vertex && (nextCredentialId === '' || nextCredentialId === GEMINI_SOURCE_MEDIA_CREDENTIAL_ID)) {
        setCustomPickerOpen(false)
      }
      setStatus('saved')
      selfDispatchRef.current = true
      try { window.dispatchEvent(new Event('klaus:models-changed')) }
      finally { selfDispatchRef.current = false }
    } catch {
      if (seq === saveSeqRef.current) setStatus('failed')
    }
  }

  // Flush a dirty, valid Vertex project ID if the user navigates away before debounce completes.
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      if (!vertex) return
      const cur = latestRef.current
      const trimmed = cur.project.trim()
      if (cur.status !== 'loading' && cur.credentialId && validVertexProject(trimmed)
        && (cur.credentialId !== cur.savedCredentialId || trimmed !== cur.savedProject)) {
        void api.set({ source, credentialId: cur.credentialId, projectId: trimmed }).catch(() => {})
      }
    }
  }, [api, source, vertex])

  const {
    geminiSourceEligible,
    customOptions,
    selectableOptions,
    selected,
    usingCustomEntry,
    missingCustomEntry,
    standaloneBoundActive,
    standaloneBoundSignedOut,
    standaloneBoundCustomBase,
    showBindingRow,
  } = resolveGoogleMediaBindingView({
    source,
    model,
    rows,
    geminiSource,
    credentialId,
    savedCredentialId,
    customPickerOpen,
    t,
  })

  const emptyPlaceholder = vertex
    ? t('google_media_no_vertex_keys')
    : (selectableOptions.length ? t('google_media_choose') : t('google_media_no_custom_gemini'))
  const items = [{ value: '', label: emptyPlaceholder, disabled: true }, ...selectableOptions]
  const trimmedProject = project.trim()
  const invalidProject = vertex && Boolean(trimmedProject) && !validVertexProject(trimmedProject)
  const busy = status === 'loading' || pending
  const isLoaded = status !== 'loading'

  const tooltipParts = [
    t(vertex ? 'google_media_help' : 'google_media_help_gemini'),
    t(vertex ? 'google_media_vertex' : 'google_media_gemini'),
    ...(vertex ? [t(veo ? 'google_media_veo' : 'google_media_global')] : []),
    ...(vertex && kind === 'music' ? [t('google_media_preview')] : []),
    ...(kind === 'audio' ? [t('google_media_speech')] : []),
    ...(!veo && kind === 'video' ? [t('google_media_omni')] : []),
  ].filter(Boolean)
  const tooltipText = tooltipParts.join(' ')

  const handleCredentialChange = (value: string) => {
    setCredential(value)
    latestRef.current.credentialId = value
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (!vertex) {
      void commitBinding(value, '')
      return
    }
    const currentProject = latestRef.current.project.trim()
    if (validVertexProject(currentProject)) {
      void commitBinding(value, currentProject)
    } else {
      setStatus('ready')
    }
  }

  const handleProjectChange = (nextValue: string) => {
    setProject(nextValue)
    latestRef.current.project = nextValue
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    const nextTrimmed = nextValue.trim()
    const currentCred = latestRef.current.credentialId || selected
    if (currentCred && validVertexProject(nextTrimmed)) {
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null
        void commitBinding(currentCred, nextTrimmed)
      }, VERTEX_AUTOSAVE_DEBOUNCE_MS)
    } else {
      setStatus('ready')
    }
  }

  const flushVertexProject = (liveValue?: string) => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    const nextTrimmed = (liveValue ?? latestRef.current.project).trim()
    const currentCred = latestRef.current.credentialId || selected
    if (currentCred && validVertexProject(nextTrimmed)) {
      void commitBinding(currentCred, nextTrimmed)
    }
  }

  const switchBackToDefaultGemini = () => {
    const nextId = geminiSourceEligible ? GEMINI_SOURCE_MEDIA_CREDENTIAL_ID : ''
    setCredential(nextId)
    void commitBinding(nextId, '')
  }

  let footnoteText = ''
  let footnoteTone: 'muted' | 'warn' | 'alert' = 'muted'
  let footnoteStatusAttr: string | undefined
  if (status === 'failed') {
    footnoteText = t('settings_failed')
    footnoteTone = 'alert'
  } else if (vertex) {
    if (invalidProject) {
      footnoteText = t('google_media_invalid_project')
      footnoteTone = 'alert'
    } else if (isLoaded && !selectableOptions.length) {
      footnoteText = t('google_media_vertex_no_keys_hint')
      footnoteTone = 'warn'
    } else {
      footnoteText = t('google_media_vertex_hint_short')
    }
  } else if (isLoaded) {
    if (missingCustomEntry) {
      footnoteText = t('google_media_custom_key_missing')
      footnoteTone = 'alert'
    } else if (usingCustomEntry) {
      footnoteText = t('google_media_custom_key_active')
    } else if (standaloneBoundCustomBase) {
      footnoteText = t('google_media_source_gemini_custom_base_short')
      footnoteTone = 'alert'
      footnoteStatusAttr = 'source-custom-base'
    } else if (standaloneBoundSignedOut) {
      footnoteText = t('google_media_source_gemini_missing_short')
      footnoteTone = 'warn'
      footnoteStatusAttr = 'source-unconfigured'
    } else if (standaloneBoundActive) {
      footnoteText = geminiSource.apiKeyMasked
        ? t('google_media_source_gemini_reusing_masked').replace('{masked}', geminiSource.apiKeyMasked)
        : t('google_media_source_gemini_reusing')
      footnoteStatusAttr = 'source-active'
    }
  }

  const saveIndicator = status === 'saving' ? t('saving') : status === 'saved' ? t('saved') : ''

  const extraRows = (
    <>
      {((vertex) || (isLoaded && showBindingRow)) && (
        <div className="pref-row" data-google-media-binding-row>
          <div className={styles['pref-row-text']}>
            <div className={styles['pref-row-label']} id={id + '-binding-label'}>{t('google_media_key_label')}</div>
          </div>
          <KlsSelect
            id={id + '-binding'}
            className={'kls-select ' + styles['model-tier-select']}
            labelId={id + '-binding-label'}
            items={items}
            bindKey={JSON.stringify([items, selected, busy])}
            value={selected}
            disabled={busy || !selectableOptions.length}
            onChange={handleCredentialChange}
          />
        </div>
      )}
      {vertex && (
        <div className="pref-row" data-google-media-project-row>
          <div className={styles['pref-row-text']}>
            <label className={styles['pref-row-label']} htmlFor={id + '-project'}>{t('google_media_project')}</label>
          </div>
          <input
            id={id + '-project'}
            className={styles['media-text-input']}
            value={project}
            placeholder={t('google_media_project_placeholder')}
            maxLength={30}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={invalidProject || undefined}
            onChange={e => handleProjectChange(e.target.value)}
            onBlur={e => flushVertexProject(e.currentTarget.value)}
            onKeyDown={e => { if (e.key === 'Enter') flushVertexProject(e.currentTarget.value) }}
          />
        </div>
      )}
    </>
  )

  const footnote = (isLoaded || vertex) ? (
    <div className={styles['media-binding-footnote']} data-google-media-footnote={source}>
      <div
        className={styles['media-binding-footnote-text']}
        data-tone={footnoteTone}
        data-google-media-status={footnoteStatusAttr}
        role={footnoteTone === 'alert' ? 'alert' : undefined}
      >
        <span className={styles['media-binding-footnote-copy']}>{footnoteText}</span>
        {saveIndicator && <span className={styles['media-binding-footnote-status']} data-google-media-save-state={status}>· {saveIndicator}</span>}
        {tooltipText && (
          <span
            className={styles['section-info-icon']}
            data-klaus-tip={tooltipText}
            aria-label={tooltipText}
          >
            <Icon name="settings-section-info" size={14} />
          </span>
        )}
      </div>
      <div className={styles['media-binding-footnote-actions']}>
        {vertex ? (
          <button type="button" className={styles['media-binding-link']} onClick={() => openModelSettings('custom')}>
            {t(!selectableOptions.length ? 'google_media_add_key_action' : 'google_media_manage_keys_action')}
          </button>
        ) : (
          <>
            {usingCustomEntry && geminiSourceEligible && (
              <button type="button" className={styles['media-binding-link']} disabled={busy || status === 'saving'} onClick={switchBackToDefaultGemini}>
                {t('google_media_use_default_key')}
              </button>
            )}
            {!usingCustomEntry && !missingCustomEntry && (customOptions.length > 0 || standaloneBoundActive || customPickerOpen) && (
              <button
                type="button"
                className={styles['media-binding-link']}
                data-google-media-toggle-custom
                onClick={() => setCustomPickerOpen(open => !open)}
              >
                {t(customPickerOpen ? 'google_media_collapse_key' : 'google_media_use_other_key')}
              </button>
            )}
            {customPickerOpen && customOptions.length === 0 && (
              <button type="button" className={styles['media-binding-link']} onClick={() => openModelSettings('custom')}>
                {t('google_media_add_key_action')}
              </button>
            )}
            {missingCustomEntry && (
              <button type="button" className={styles['media-binding-link']} onClick={() => openModelSettings('custom')}>
                {t('google_media_manage_keys_action')}
              </button>
            )}
            {standaloneBoundSignedOut && (
              <button type="button" className={styles['media-binding-link']} onClick={() => openModelSettings('gemini')}>
                {t('google_media_configure_action')}
              </button>
            )}
            {standaloneBoundCustomBase && (
              <button type="button" className={styles['media-binding-link']} onClick={() => openModelSettings('gemini')}>
                {t('google_media_edit_action')}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  ) : null

  return (
    <div data-google-media={source}>
      {(children || vertex || (isLoaded && showBindingRow)) && (
        <div className={`${styles['pref-card']} ${styles['default-model-card']}`} data-model-settings-card>
          {children}
          {extraRows}
        </div>
      )}
      {footnote}
    </div>
  )
}
