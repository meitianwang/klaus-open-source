// 归档会话 tab（迁自 js/settings.js 的 loadArchivedSessionsTab）：
// 搜索/项目筛选/按项目分组、打开（关设置切会话）、取消归档（生命周期控制器
// 防重入）、全部删除（rendererProductContracts 驱动逐个删 + 失败上浮）。
import { useEffect, useMemo, useRef, useState } from 'react'
import { DropdownSelect } from '../../components/DropdownSelect'
import { useT } from '../../i18n'
import { commandMenuExtText, useCommandMenuExtText, type CommandMenuExtKey } from '../../i18n/command-menu-ext-messages'
import type { MissingSessionScanResult } from '../../../../contracts/missing-sessions'
import { Icon, rawIconHtml } from '../../components/Icon'
import { SettingsPage } from './kv'
import { useSettingsSnapshot } from './settings-snapshot'
import { ensureSettingsAccountListener } from '../profile/ProfilePage'
import styles from './settings.module.css'
import { settingsErrorText } from './settings-error-text'

const w = () => window as any

function Raw({ name }: { name: string }) {
  return <span style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: rawIconHtml(name) }} />
}

interface ArchivedSession {
  id: string
  workdir?: string
  updatedAt?: number
  createdAt?: number
}

export function formatMissingSessionScanMessage(
  result: MissingSessionScanResult,
  te: (key: CommandMenuExtKey, vars?: Record<string, string | number>) => string = commandMenuExtText,
): string {
  const scanned = Math.max(0, Number(result.scanned) || 0)
  const recovered = Math.max(0, Number(result.recovered) || 0)
  const active = Math.max(0, Number(result.recoveredActive) || 0)
  const archived = Math.max(0, Number(result.recoveredArchived) || 0)
  const skipped = Math.max(0, Number(result.skipped) || 0)

  let base: string
  if (recovered === 0) {
    base = te('missing_sessions_none_found', { scanned })
  } else if (active > 0 && archived > 0) {
    base = te('missing_sessions_recovered_split', { recovered, active, archived, scanned })
  } else if (recovered === 1) {
    base = te('missing_sessions_recovered_one', { scanned })
  } else {
    base = te('missing_sessions_recovered_many', { recovered, scanned })
  }
  if (skipped > 0) {
    base += te('missing_sessions_skipped_suffix', { skipped })
  }
  return base
}

export function ArchivedSessionsTab() {
  const t = useT()
  const te = useCommandMenuExtText()
  const [archived, setArchived, beginRead] = useSettingsSnapshot<ArchivedSession[] | null>('account:archived-sessions', null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadSequence, setReloadSequence] = useState(0)
  const [query, setQuery] = useState('')
  const [selectedProject, setSelectedProject] = useState('all')
  const [deleteAllPending, setDeleteAllPending] = useState(false)
  const [scanPending, setScanPending] = useState(false)
  const [scanFeedback, setScanFeedback] = useState<{ kind: 'success' | 'neutral' | 'error'; text: string } | null>(null)
  const [, setTick] = useState(0)
  // 生命周期控制器跨渲染持有（isPending 驱动行 busy 态；bump 强制重渲）。
  const lifecycleRef = useRef<any>(null)
  if (!lifecycleRef.current) {
    lifecycleRef.current = w().KlausRendererProductContracts.createArchivedLifecycleController()
  }
  const bump = () => setTick(n => n + 1)

  useEffect(() => {
    const off = w().klaus?.storage?.onChanged?.(() => setReloadSequence(value => value + 1))
    return () => { off?.() }
  }, [])

  useEffect(() => {
    ensureSettingsAccountListener()
    let cancelled = false
    const publish = beginRead()
    void (async () => {
      try {
        const list = await w().klaus.session.listArchived()
        list.sort((a: ArchivedSession, b: ArchivedSession) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0))
        if (!cancelled && publish(list)) setLoadError(null)
      } catch (error: any) {
        if (!cancelled) setLoadError(settingsErrorText('archived-load', error, 'archived_sessions_load_failed'))
      }
    })()
    return () => { cancelled = true }
  }, [reloadSequence, beginRead])

  const projectKey = (session: ArchivedSession) => String(session?.workdir || '').trim() || '__no_project__'
  const projectLabel = (key: string) => {
    if (key === '__no_project__') return t('archived_no_project')
    const normalized = key.replace(/[\\/]+$/, '')
    return normalized.split(/[\\/]/).pop() || key
  }
  const formatDate = (value: number | undefined) => {
    if (!value) return ''
    const date = new Date(Number(value) || 0)
    if (Number.isNaN(date.getTime())) return ''
    return new Intl.DateTimeFormat(w().getLang?.() === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date)
  }

  useEffect(() => {
    if (!archived || selectedProject === 'all') return
    const available = archived.some(session => projectKey(session) === selectedProject)
    if (!available) setSelectedProject('all')
  }, [archived, selectedProject])

  const groups = useMemo(() => {
    if (!archived) return new Map<string, ArchivedSession[]>()
    const needle = query.trim().toLocaleLowerCase()
    const visible = archived.filter(session => {
      if (selectedProject !== 'all' && projectKey(session) !== selectedProject) return false
      if (!needle) return true
      const title = String(w().sessionDisplayTitle(session) || t('untitled')).toLocaleLowerCase()
      return title.includes(needle) || projectLabel(projectKey(session)).toLocaleLowerCase().includes(needle)
    })
    const map = new Map<string, ArchivedSession[]>()
    for (const session of visible) {
      const key = projectKey(session)
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(session)
    }
    return map
  }, [archived, query, selectedProject, t])

  const errorNotice = loadError == null ? null : (
    <div className={`${styles['archived-settings-empty']} error`} role="alert">
      <span>{loadError}</span>
      <button type="button" className="btn-sm" onClick={() => setReloadSequence(value => value + 1)}>{t('sessions_retry')}</button>
    </div>
  )
  if (!archived) {
    return (
      <SettingsPage title={t('archived_sessions')} subtitle={t('archived_settings_desc')}>
        {errorNotice || <div className={styles['archived-settings-empty']}>{t('loading')}</div>}
      </SettingsPage>
    )
  }

  const lifecycle = lifecycleRef.current
  const contracts = w().KlausRendererProductContracts
  const projects = [...new Set(archived.map(projectKey))]
    .sort((a, b) => projectLabel(a).localeCompare(projectLabel(b)))

  const deleteAll = async () => {
    if (deleteAllPending) return
    const confirmed = await w().klausDialog.confirm({ message: t('archived_delete_all_confirm'), danger: true })
    if (!confirmed) return
    setDeleteAllPending(true)
    try {
      const results = await contracts.runArchivedDeleteAll(
        lifecycle,
        [...archived],
        async (sessionId: string) => {
          try {
            await w().deleteSession(sessionId, { skipConfirm: true })
            return { ok: true }
          } catch (error: any) {
            return { ok: false, code: error?.code, error: error?.message || String(error) }
          }
        },
        bump,
      )
      const failure = results.find(({ result }: any) => (
        result?.ok === false
        && result?.code !== 'lifecycle_operation_in_progress'
        && result?.code !== 'session_deleted'
      ))
      if (failure) {
        await w().klausDialog.alert(
          settingsErrorText('archived-delete-all', failure.result?.error || failure.result?.code, 'archived_delete_all_failed'),
        )
      }
      setReloadSequence(value => value + 1)
    } catch (error: any) {
      setLoadError(settingsErrorText('archived-load', error, 'archived_sessions_load_failed'))
    } finally {
      setDeleteAllPending(false)
    }
  }

  const openSession = async (sessionId: string) => {
    if (lifecycle.isPending(sessionId)) return
    const operation = lifecycle.run(sessionId, 'open', async () => {
      try {
        await w().listArchivedSessions()
        w().closeSettings()
        await w().switchSession(sessionId)
        return { ok: true }
      } catch (error: any) {
        return { ok: false, error: error?.message || String(error) }
      }
    })
    bump()
    const result = await operation
    bump()
    if (!result?.ok) {
      await w().klausDialog.alert(settingsErrorText('archived-open', result?.error, 'archived_open_failed'))
      return
    }
  }

  const unarchive = async (sessionId: string) => {
    if (lifecycle.isPending(sessionId)) return
    const operation = lifecycle.run(sessionId, 'unarchive', async () => {
      try {
        return await w().klaus.session.unarchive(sessionId)
      } catch (error: any) {
        return { ok: false, error: error?.message || String(error) }
      }
    })
    bump()
    const result = await operation
    if (!contracts.shouldRefreshAfterUnarchive(result)) {
      bump()
      await w().klausDialog.alert(
        t('archived_unarchive_failed').replace(
          '{reason}',
          settingsErrorText('archived-unarchive', result?.error || result?.code || result?.status, 'setup_status_unknown'),
        ),
      )
      return
    }
    const refreshed = await w().klaus.session.listArchived()
    await w().updateSessionInList()
    const next = [...refreshed]
    next.sort((a: ArchivedSession, b: ArchivedSession) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0))
    if (result?.ok === true) w().showToast(t('archived_unarchive_success'))
    setArchived(next)
  }

  const scanMissing = async () => {
    if (scanPending) return
    const runner = w().klaus?.session?.scanMissing
    if (typeof runner !== 'function') return
    setScanPending(true)
    try {
      const result: MissingSessionScanResult = await runner()
      const text = formatMissingSessionScanMessage(result, te)
      setScanFeedback({ kind: result.recovered > 0 ? 'success' : 'neutral', text })
      if (result.recovered > 0) {
        setReloadSequence(value => value + 1)
        await w().updateSessionInList?.()
      }
    } catch (error: any) {
      const reason = error?.message || String(error || '')
      setScanFeedback({ kind: 'error', text: te('missing_sessions_scan_failed', { reason }) })
    } finally {
      setScanPending(false)
    }
  }

  return (
    <SettingsPage
      title={t('archived_sessions')} subtitle={t('archived_settings_desc')}
      actions={
        <div className={styles['archived-settings-header-actions']}>
          <button
            type="button"
            className={styles['archived-settings-scan']}
            aria-busy={scanPending}
            disabled={scanPending || deleteAllPending}
            onClick={() => { void scanMissing() }}
          >
            <Icon name="scan" size={15} />
            <span>{scanPending ? te('missing_sessions_scanning') : te('missing_sessions_scan_btn')}</span>
          </button>
          <button
            type="button" className={styles['archived-settings-delete-all']} aria-busy={deleteAllPending}
            disabled={!archived.length || deleteAllPending || scanPending}
            onClick={() => { void deleteAll() }}
          >
            <Raw name="trash" />
            {t('archived_delete_all')}
          </button>
        </div>
      }
    >
      {errorNotice}
      {scanFeedback ? (
        <div
          className={`${styles['archived-settings-scan-notice']}${scanFeedback.kind === 'error' ? ` ${styles['archived-settings-scan-notice-error']}` : scanFeedback.kind === 'success' ? ` ${styles['archived-settings-scan-notice-success']}` : ''}`}
          role={scanFeedback.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          <span>{scanFeedback.text}</span>
          <button
            type="button"
            className={styles['archived-settings-scan-dismiss']}
            aria-label={te('missing_sessions_dismiss_aria')}
            onClick={() => setScanFeedback(null)}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      ) : null}
      <div className={styles['archived-settings-toolbar']}>
        <label className={styles['archived-settings-search']}>
          <Raw name="archived-search" />
          <input
            type="search" value={query} placeholder={t('archived_search_placeholder')} aria-label={t('archived_search_placeholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <DropdownSelect
          block
          style={{ width: '220px', flexShrink: 0 }}
          ariaLabel={t('archived_project_filter')}
          value={selectedProject}
          items={[
            { value: 'all', label: t('archived_all_projects'), leading: <Raw name="folder" /> },
            ...projects.map(key => ({ value: key, label: projectLabel(key), leading: <Raw name="folder" /> })),
          ]}
          onChange={setSelectedProject}
        />
      </div>
      <div className="archived-settings-body">
        {groups.size ? [...groups.entries()].map(([key, sessions]) => (
          <section className={styles['archived-settings-group']} key={key}>
            <div className={styles['archived-settings-group-header']}>
              <div className={styles['archived-settings-project-name']}>
                <Raw name="folder" />
                <span>{projectLabel(key)}</span>
              </div>
              <span>{t('archived_count').replace('{count}', String(sessions.length))}</span>
            </div>
            <div className={styles['archived-settings-list']}>
              {sessions.map(session => {
                const pending = deleteAllPending || lifecycle.isPending(session.id)
                return (
                  <div className={styles['archived-settings-row']} data-session-id={session.id} aria-busy={pending} key={session.id}>
                    <button
                      type="button" className={styles['archived-settings-session-main']} disabled={pending}
                      aria-label={`${t('archived_open')}: ${w().sessionDisplayTitle(session) || t('untitled')}`}
                      onClick={() => { void openSession(session.id) }}
                    >
                      <span className={styles['archived-settings-session-title']}>{w().sessionDisplayTitle(session) || t('untitled')}</span>
                      <span className={styles['archived-settings-session-date']}>{formatDate(session.updatedAt || session.createdAt)}</span>
                    </button>
                    <div className={styles['archived-settings-actions']}>
                      <button
                        type="button" className="btn-sm" disabled={pending}
                        onClick={() => { void unarchive(session.id) }}
                      >{t('archived_unarchive')}</button>
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )) : <div className={styles['archived-settings-empty']}>{t('archived_sessions_empty')}</div>}
      </div>
    </SettingsPage>
  )
}
