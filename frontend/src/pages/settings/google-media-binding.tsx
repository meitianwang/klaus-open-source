import { useEffect, useState } from 'react'
import { VERTEX_VEO_MODEL, supportsGoogleMediaEndpoint, validVertexProject, type GoogleMediaSource, type MediaModelKind } from '../../../../contracts/effective-media-models'
import { useT } from '../../i18n'
import { KlsSelect } from './model-shared'
import styles from './settings.module.css'

type Entry = { id: string; name: string; provider: string; baseUrl?: string }

export function GoogleMediaBinding({ source, kind, id, model, pending }: {
  source: GoogleMediaSource; kind: MediaModelKind; id: string; model: string; pending: boolean
}) {
  const t = useT()
  const veo = model === VERTEX_VEO_MODEL
  const vertex = source === 'vertex'
  const [rows, setRows] = useState<Entry[]>([])
  const [credentialId, setCredential] = useState('')
  const [project, setProject] = useState('')
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'failed'>('loading')
  const api = (window as any).klaus.settings[kind + 'Gen']
  useEffect(() => {
    let disposed = false
    void Promise.all([(window as any).klaus.settings.models.list(), api.get(source)]).then(([choices, config]) => {
      if (disposed) return
      if (!Array.isArray(choices) || config?.error) throw new Error('Invalid model settings')
      const matches = choices.filter((row: Entry) => row.provider === source)
      setRows(matches)
      setCredential(matches.some(row => row.id === config.credentialId) ? config.credentialId : '')
      setProject(config.projectId ?? '')
      setStatus('ready')
    }).catch(() => { if (!disposed) setStatus('failed') })
    return () => { disposed = true }
  }, [api, source, kind])
  const eligible = rows.filter(row => supportsGoogleMediaEndpoint(source, model, row.baseUrl))
  const selected = eligible.some(row => row.id === credentialId) ? credentialId : ''
  const items = [{ value: '', label: t('google_media_choose'), disabled: true }, ...eligible.map(row => ({ value: row.id, label: row.name || row.id }))]
  const invalid = vertex && !validVertexProject(project.trim())
  const busy = status === 'saving' || status === 'loading' || pending
  const save = async () => {
    setStatus('saving')
    try {
      const result = await api.set({ source, credentialId, ...(vertex ? { projectId: project.trim() } : {}) })
      if (!result?.ok) throw new Error('Binding rejected')
      setStatus('saved')
      window.dispatchEvent(new Event('klaus:models-changed'))
    } catch { setStatus('failed') }
  }
  return <div className={styles['pref-card']} data-google-media={source}>
    <div className="pref-row">
      <div className={styles['pref-row-label']} id={id + '-binding-label'}>{t('google_media_binding')}</div>
      <KlsSelect id={id + '-binding'} className={'kls-select ' + styles['model-tier-select']} labelId={id + '-binding-label'}
        items={items} bindKey={JSON.stringify([items, selected, busy])} value={selected} disabled={busy || !eligible.length}
        onChange={value => { setCredential(value); setStatus('ready') }} />
    </div>
    {vertex && <label className="pref-row">{t('google_media_project')}
      <input className="form-input" value={project} maxLength={30} disabled={busy} spellCheck={false} autoComplete="off"
        onChange={e => { setProject(e.target.value); setStatus('ready') }} />
    </label>}
    <div className="pref-row">
      <div className={styles['pref-row-text']}>
        <p className="card-meta">{t('google_media_help')} {vertex ? t('google_media_vertex') : t('google_media_gemini')} {vertex && t(veo ? 'google_media_veo' : 'google_media_global')} {vertex && kind === 'music' && t('google_media_preview')} {kind === 'audio' && t('google_media_speech')} {!veo && kind === 'video' && t('google_media_omni')}</p>
        {invalid && project && <p role="alert">{t('google_media_invalid_project')}</p>}
        {status === 'failed' && <p role="alert">{t('settings_failed')}</p>}
      </div>
      <button type="button" className="btn-sm" disabled={busy || !selected || invalid || status === 'saved'} onClick={() => void save()}>{t(status === 'saved' ? 'saved' : status === 'saving' ? 'saving' : 'save')}</button>
    </div>
  </div>
}
