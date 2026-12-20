import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../../i18n'
import { SettingsPage } from './kv'
import { settingsErrorText } from './settings-error-text'
import {
  clampRatioPercent,
  computeInstructionBudget,
  formatCount,
  isRemoteProjectPath,
  type InstructionGetReply,
  type InstructionScope,
  type InstructionSetReply,
  type InstructionSnapshot,
} from './instructions-model'
import styles from './instructions-settings.module.css'

const w = () => window as any

export interface InstructionProjectOption {
  path: string
  name: string
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path

async function loadProjectOptions(): Promise<InstructionProjectOption[]> {
  const results = await Promise.allSettled([
    w().klaus?.projects?.list?.(),
    w().klaus?.workspaces?.list?.(),
  ])
  const read = (index: number) => results[index]?.status === 'fulfilled' ? results[index].value : undefined
  const projects = read(0)
  const workspaces = read(1)
  const map = new Map<string, string>()

  for (const root of Array.isArray(projects?.roots) ? projects.roots : []) {
    const path = typeof root === 'string' ? root : root?.path
    if (typeof path === 'string' && path.trim() && !isRemoteProjectPath(path)) {
      map.set(path, projects?.labels?.[path] || folderName(path))
    }
  }
  for (const workspace of Array.isArray(workspaces?.workspaces) ? workspaces.workspaces : []) {
    const roots = Array.isArray(workspace?.roots) ? workspace.roots : []
    for (const root of roots) {
      if (typeof root === 'string' && root.trim() && !isRemoteProjectPath(root) && !map.has(root)) {
        map.set(root, roots.length === 1 && workspace.name ? workspace.name : folderName(root))
      }
    }
  }
  return [...map.entries()].map(([path, name]) => ({ path, name }))
}

export interface InstructionsSettingsTabProps {
  /** Optional initial overrides used by isolated preview harnesses and tests. */
  initialScope?: 'global' | 'project'
  initialProjectRoot?: string
  initialSnapshot?: InstructionSnapshot
  initialProjects?: InstructionProjectOption[]
  initialDraft?: string
  initialConflict?: boolean
  initialError?: string
}

export function InstructionsSettingsTab(props: InstructionsSettingsTabProps = {}) {
  const t = useT()
  const [scopeKind, setScopeKind] = useState<'global' | 'project'>(props.initialScope ?? 'global')
  const [projects, setProjects] = useState<InstructionProjectOption[]>(props.initialProjects ?? [])
  const [projectsLoaded, setProjectsLoaded] = useState(Boolean(props.initialProjects))
  const [selectedProject, setSelectedProject] = useState<string>(props.initialProjectRoot ?? props.initialProjects?.[0]?.path ?? '')

  const [snapshot, setSnapshot] = useState<InstructionSnapshot | null>(props.initialSnapshot ?? null)
  const [draft, setDraft] = useState<string>(props.initialDraft ?? props.initialSnapshot?.content ?? '')
  const [loading, setLoading] = useState(!props.initialSnapshot)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(props.initialError ?? '')
  const [conflict, setConflict] = useState(Boolean(props.initialConflict))
  const [savedNotice, setSavedNotice] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [pendingSwitch, setPendingSwitch] = useState<{ kind: 'global' | 'project'; projectRoot?: string } | null>(null)

  const requestSeq = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const controlled = Boolean(props.initialSnapshot)

  const isDirty = snapshot !== null && draft !== snapshot.content

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current)
    if (savedTimer.current) clearTimeout(savedTimer.current)
  }, [])

  useEffect(() => {
    if (props.initialProjects) return
    let cancelled = false
    void loadProjectOptions()
      .then(list => {
        if (cancelled) return
        setProjects(list)
        setProjectsLoaded(true)
        setSelectedProject(prev => prev && list.some(item => item.path === prev) ? prev : (list[0]?.path ?? ''))
      })
      .catch(() => {
        if (!cancelled) setProjectsLoaded(true)
      })
    return () => { cancelled = true }
  }, [props.initialProjects])

  const loadScope = useCallback(async (kind: 'global' | 'project', projectRoot?: string) => {
    if (kind === 'project' && !projectRoot) {
      setSnapshot(null)
      setDraft('')
      setLoading(false)
      setError('')
      setConflict(false)
      return
    }
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    setConflict(false)
    setSavedNotice(false)
    setPendingSwitch(null)
    try {
      const api = w().settingsApi?.instructions
      if (!api?.get) throw new Error(t('instructions_load_failed'))
      const params: InstructionScope = kind === 'global'
        ? { scope: 'global' }
        : { scope: 'project', projectRoot: projectRoot! }
      const reply: InstructionGetReply = await api.get(params)
      if (seq !== requestSeq.current) return
      if (!reply || reply.ok !== true) {
        throw new Error(reply && 'error' in reply ? reply.error : t('instructions_load_failed'))
      }
      const { ok: _ok, ...nextSnapshot } = reply
      setSnapshot(nextSnapshot)
      setDraft(nextSnapshot.content)
      setError('')
    } catch (reason) {
      if (seq !== requestSeq.current) return
      setError(settingsErrorText('instructions-load', reason, 'instructions_load_failed'))
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (controlled) return
    void loadScope(scopeKind, scopeKind === 'project' ? selectedProject : undefined)
  }, [controlled, scopeKind, selectedProject, loadScope])

  const requestSwitch = (kind: 'global' | 'project', projectRoot?: string) => {
    const nextProject = projectRoot ?? selectedProject
    if (kind === scopeKind && (kind === 'global' || nextProject === selectedProject)) return
    if (isDirty) {
      setPendingSwitch({ kind, projectRoot: nextProject })
      return
    }
    setScopeKind(kind)
    if (kind === 'project' && projectRoot !== undefined) setSelectedProject(projectRoot)
  }

  const confirmSwitch = () => {
    if (!pendingSwitch) return
    const next = pendingSwitch
    setPendingSwitch(null)
    setScopeKind(next.kind)
    if (next.kind === 'project' && next.projectRoot !== undefined) setSelectedProject(next.projectRoot)
  }

  const budget = useMemo(() => {
    if (!snapshot) return null
    return computeInstructionBudget(draft, snapshot.otherEntries, snapshot.fallback, snapshot.limits)
  }, [draft, snapshot])

  const handleSave = useCallback(async () => {
    if (!snapshot || saving || !isDirty) return
    if (budget?.fileTooLargeToSave) {
      setError(t('instructions_budget_too_large_save'))
      return
    }
    setSaving(true)
    setError('')
    setSavedNotice(false)
    try {
      const api = w().settingsApi?.instructions
      if (!api?.set) throw new Error(t('instructions_save_failed'))
      const payload = snapshot.scope === 'global'
        ? { scope: 'global' as const, content: draft, expectedRevision: snapshot.revision }
        : { scope: 'project' as const, projectRoot: snapshot.projectRoot!, content: draft, expectedRevision: snapshot.revision }
      const reply: InstructionSetReply = await api.set(payload)
      if (!reply || reply.ok !== true) {
        if (reply && reply.code === 'CONFLICT') {
          setConflict(true)
          setError('')
          return
        }
        throw new Error(reply && 'error' in reply ? reply.error : t('instructions_save_failed'))
      }
      const { ok: _ok, ...saved } = reply
      setSnapshot(saved)
      setDraft(saved.content)
      setConflict(false)
      setError('')
      setSavedNotice(true)
      if (savedTimer.current) clearTimeout(savedTimer.current)
      savedTimer.current = setTimeout(() => setSavedNotice(false), 3000)
    } catch (reason) {
      // Preserve draft and revision on any failure so nothing is lost.
      setError(settingsErrorText('instructions-save', reason, 'instructions_save_failed'))
    } finally {
      setSaving(false)
    }
  }, [snapshot, saving, isDirty, budget, draft, t])

  const handleCopyPath = async () => {
    if (!snapshot) return
    try {
      await navigator.clipboard.writeText(snapshot.path)
      setCopyState('copied')
    } catch {
      setCopyState('failed')
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyState('idle'), 2000)
  }

  const handleDiscard = () => {
    if (!snapshot) return
    setDraft(snapshot.content)
    setError('')
    setPendingSwitch(null)
  }

  const handleReload = () => {
    if (!snapshot) return
    void loadScope(snapshot.scope, snapshot.projectRoot)
  }

  const statusBadge = !snapshot
    ? null
    : isDirty
      ? { cls: styles['status-unsaved'], label: t('instructions_status_unsaved') }
      : !snapshot.exists
        ? { cls: styles['status-new'], label: t('instructions_status_new') }
        : { cls: styles['status-saved'], label: t('instructions_status_saved') }

  const budgetWarnings: Array<{ tone: 'amber' | 'red'; text: string }> = []
  if (budget) {
    if (budget.fileTooLargeToSave) {
      budgetWarnings.push({ tone: 'red', text: t('instructions_budget_too_large_save') })
    }
    if (budget.fileExceeded) {
      budgetWarnings.push({
        tone: 'red',
        text: t('instructions_budget_exceeded_file').replaceAll('{limit}', formatCount(budget.fileLimit)),
      })
    } else if (budget.totalExceeded) {
      budgetWarnings.push({
        tone: 'red',
        text: t('instructions_budget_exceeded_total').replaceAll('{limit}', formatCount(budget.totalLimit)),
      })
    } else if (budget.fileRatio >= 0.8) {
      budgetWarnings.push({
        tone: 'amber',
        text: t('instructions_budget_warn_file').replaceAll('{limit}', formatCount(budget.fileLimit)),
      })
    } else if (budget.totalRatio >= 0.8) {
      budgetWarnings.push({
        tone: 'amber',
        text: t('instructions_budget_warn_total').replaceAll('{limit}', formatCount(budget.totalLimit)),
      })
    }
  }

  const tierLabel = (tier: 'user' | 'project' | 'local') =>
    tier === 'user' ? t('instructions_tier_user') : tier === 'local' ? t('instructions_tier_local') : t('instructions_tier_project')

  return (
    <SettingsPage title={t('instructions_title')} subtitle={t('instructions_desc')}>
      <div className={styles.layout}>
        <div className={styles['scope-bar']}>
          <div className={styles.segmented} role="tablist" aria-label={t('instructions_scope_label')}>
            <button
              type="button"
              role="tab"
              aria-selected={scopeKind === 'global'}
              className={`${styles['segment-btn']}${scopeKind === 'global' ? ` ${styles['segment-active']}` : ''}`}
              disabled={saving}
              onClick={() => requestSwitch('global')}
            >
              {t('instructions_scope_global')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scopeKind === 'project'}
              className={`${styles['segment-btn']}${scopeKind === 'project' ? ` ${styles['segment-active']}` : ''}`}
              disabled={saving}
              onClick={() => requestSwitch('project', selectedProject || projects[0]?.path || '')}
            >
              {t('instructions_scope_project_group')}
            </button>
          </div>

          {scopeKind === 'project' && projects.length > 0 && (
            <div className={styles['project-picker']}>
              <select
                className={styles['project-select']}
                aria-label={t('instructions_scope_project_group')}
                value={selectedProject}
                disabled={saving}
                onChange={event => requestSwitch('project', event.target.value)}
              >
                {projects.map(project => (
                  <option key={project.path} value={project.path}>
                    {project.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {pendingSwitch && (
          <div className={`${styles['notice-box']} ${styles['notice-warning']}`} role="alert">
            <div className={styles['inline-confirm']} style={{ width: '100%' }}>
              <span className={styles['notice-text']}>{t('instructions_unsaved_switch_confirm')}</span>
              <div className={styles['notice-actions']}>
                <button type="button" className="btn-sm" onClick={() => setPendingSwitch(null)}>
                  {t('cancel')}
                </button>
                <button type="button" className="btn-sm btn-primary" onClick={confirmSwitch}>
                  {t('instructions_discard')}
                </button>
              </div>
            </div>
          </div>
        )}

        {scopeKind === 'project' && projectsLoaded && projects.length === 0 ? (
          <div className={styles['empty-state']}>{t('instructions_scope_no_projects')}</div>
        ) : loading ? (
          <div className={styles['empty-state']}>{t('loading')}</div>
        ) : error && !snapshot ? (
          <div className={`${styles['notice-box']} ${styles['notice-danger']}`} role="alert">
            <div className={styles['notice-copy']}>
              <span className={styles['notice-text']}>{error}</span>
            </div>
            <div className={styles['notice-actions']}>
              <button type="button" className="btn-sm" onClick={() => void loadScope(scopeKind, scopeKind === 'project' ? selectedProject : undefined)}>
                {t('instructions_reload')}
              </button>
            </div>
          </div>
        ) : snapshot && budget ? (
          <>
            <section className={styles.card}>
              <div className={styles['meta-row']}>
                <div className={styles['path-block']}>
                  <div className={styles['path-label-line']}>
                    <span>{t('instructions_file_path_label')}</span>
                    {statusBadge && <span className={`${styles['status-badge']} ${statusBadge.cls}`}>{statusBadge.label}</span>}
                  </div>
                  <code className={styles['path-value']}>{snapshot.path}</code>
                </div>
                <div className={styles['meta-actions']}>
                  <button type="button" className="btn-sm" onClick={() => void handleCopyPath()}>
                    {copyState === 'copied'
                      ? t('instructions_path_copied')
                      : copyState === 'failed'
                        ? t('instructions_copy_failed')
                        : t('instructions_copy_path')}
                  </button>
                  <button type="button" className="btn-sm" disabled={saving || loading} onClick={handleReload}>
                    {t('instructions_reload')}
                  </button>
                </div>
              </div>

              {conflict && (
                <div className={`${styles['notice-box']} ${styles['notice-danger']}`} role="alert">
                  <div className={styles['notice-copy']}>
                    <div className={styles['notice-title']}>{t('instructions_conflict_title')}</div>
                    <div className={styles['notice-text']}>{t('instructions_conflict_body')}</div>
                  </div>
                  <div className={styles['notice-actions']}>
                    <button type="button" className="btn-sm btn-primary" onClick={handleReload}>
                      {t('instructions_conflict_reload')}
                    </button>
                  </div>
                </div>
              )}

              {error && (
                <div className={`${styles['notice-box']} ${styles['notice-danger']}`} role="alert">
                  <div className={styles['notice-copy']}>
                    <div className={styles['notice-text']}>{error}</div>
                  </div>
                </div>
              )}

              {snapshot.fallback && (
                <div className={`${styles['notice-box']} ${styles['notice-info']}`} role="status">
                  <div className={styles['notice-copy']}>
                    <div className={styles['notice-text']}>
                      {(budget.fallbackActive ? t('instructions_fallback_notice') : t('instructions_fallback_superseded'))
                        .replace('{file}', snapshot.fallback.fileName)
                        .replace('{chars}', formatCount(snapshot.fallback.chars))}
                    </div>
                  </div>
                </div>
              )}

              {!snapshot.exists && !snapshot.fallback && (
                <div className={`${styles['notice-box']} ${styles['notice-info']}`} role="status">
                  <div className={styles['notice-copy']}>
                    <div className={styles['notice-text']}>{t('instructions_empty_hint')}</div>
                  </div>
                </div>
              )}

              <div className={styles['editor-field']}>
                <label htmlFor="instructions-editor-input" className={styles['editor-label']}>
                  {t('instructions_editor_label')}
                </label>
                <textarea
                  id="instructions-editor-input"
                  className={styles.textarea}
                  spellCheck={false}
                  disabled={saving}
                  value={draft}
                  placeholder={t('instructions_editor_placeholder')}
                  onChange={event => {
                    setDraft(event.target.value)
                    if (savedNotice) setSavedNotice(false)
                  }}
                  onKeyDown={event => {
                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                      event.preventDefault()
                      void handleSave()
                    }
                  }}
                />
                <p className={styles['editor-footnote']}>{t('instructions_no_import_note')}</p>
              </div>

              <div className={styles['footer-bar']}>
                <div className={styles['footer-status']}>
                  {saving
                    ? t('instructions_saving')
                    : savedNotice
                      ? <span className={styles['footer-saved']}>{t('instructions_saved_toast')}</span>
                      : isDirty
                        ? t('instructions_status_unsaved')
                        : snapshot.exists
                          ? t('instructions_status_saved')
                          : t('instructions_status_new')}
                </div>
                <div className={styles['footer-actions']}>
                  <button type="button" className="btn-sm" disabled={!isDirty || saving} onClick={handleDiscard}>
                    {t('instructions_discard')}
                  </button>
                  <button
                    type="button"
                    className="btn-sm btn-primary"
                    disabled={!isDirty || saving || budget.fileTooLargeToSave}
                    onClick={() => void handleSave()}
                  >
                    {saving
                      ? t('instructions_saving')
                      : snapshot.exists
                        ? t('instructions_save')
                        : t('instructions_create_and_save')}
                  </button>
                </div>
              </div>
            </section>

            <section className={styles['budget-card']} aria-label={t('instructions_budget_title')}>
              <div className={styles['budget-header']}>
                <h3 className={styles['budget-title']}>{t('instructions_budget_title')}</h3>
                <span className={`${styles['budget-pill']} ${
                  budget.status === 'exceeded'
                    ? styles['budget-pill-exceeded']
                    : budget.status === 'warning'
                      ? styles['budget-pill-warning']
                      : styles['budget-pill-ok']
                }`}
                >
                  {Math.round(Math.max(budget.fileRatio, budget.totalRatio) * 100)}%
                </span>
              </div>

              <div className={styles['meter-list']}>
                <div className={styles['meter-item']}>
                  <div className={styles['meter-top']}>
                    <span className={styles['meter-label']}>{t('instructions_budget_file_label')}</span>
                    <span className={styles['meter-value']}>
                      {t('instructions_budget_chars_value')
                        .replace('{used}', formatCount(budget.fileChars))
                        .replace('{limit}', formatCount(budget.fileLimit))}
                    </span>
                  </div>
                  <div
                    className={styles['meter-track']}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={budget.fileLimit}
                    aria-valuenow={Math.min(budget.fileChars, budget.fileLimit)}
                  >
                    <div
                      className={`${styles['meter-fill']}${
                        budget.fileExceeded
                          ? ` ${styles['meter-fill-exceeded']}`
                          : budget.fileRatio >= 0.8
                            ? ` ${styles['meter-fill-warning']}`
                            : ''
                      }`}
                      style={{ width: `${clampRatioPercent(budget.fileRatio)}%` }}
                    />
                  </div>
                  <span className={styles['meter-sub']}>
                    {t('instructions_budget_bytes_note').replace('{bytes}', formatCount(budget.rawBytes))}
                  </span>
                </div>

                <div className={styles['meter-item']}>
                  <div className={styles['meter-top']}>
                    <span className={styles['meter-label']}>{t('instructions_budget_total_label')}</span>
                    <span className={styles['meter-value']}>
                      {t('instructions_budget_chars_value')
                        .replace('{used}', formatCount(budget.totalChars))
                        .replace('{limit}', formatCount(budget.totalLimit))}
                    </span>
                  </div>
                  <div
                    className={styles['meter-track']}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={budget.totalLimit}
                    aria-valuenow={Math.min(budget.totalChars, budget.totalLimit)}
                  >
                    <div
                      className={`${styles['meter-fill']}${
                        budget.totalExceeded
                          ? ` ${styles['meter-fill-exceeded']}`
                          : budget.totalRatio >= 0.8
                            ? ` ${styles['meter-fill-warning']}`
                            : ''
                      }`}
                      style={{ width: `${clampRatioPercent(budget.totalRatio)}%` }}
                    />
                  </div>
                  <span className={styles['meter-sub']}>
                    {t('instructions_budget_other_files')
                      .replace('{count}', String(snapshot.otherEntries.length))
                      .replace('{chars}', formatCount(budget.otherChars))}
                  </span>
                </div>
              </div>

              {budgetWarnings.map((item, idx) => (
                <p
                  key={idx}
                  role={item.tone === 'red' ? 'alert' : 'status'}
                  className={`${styles['budget-warning-msg']} ${item.tone === 'red' ? styles['budget-warning-red'] : styles['budget-warning-amber']}`}
                >
                  {item.text}
                </p>
              ))}

              {snapshot.otherEntries.length > 0 && (
                <details className={styles['sibling-details']}>
                  <summary>{t('instructions_other_entries_toggle').replace('{count}', String(snapshot.otherEntries.length))}</summary>
                  <ul className={styles['sibling-list']}>
                    {snapshot.otherEntries.map(entry => (
                      <li key={entry.path} className={styles['sibling-row']}>
                        <span className={styles['sibling-tier']}>{tierLabel(entry.tier)}</span>
                        <span className={styles['sibling-label']}>{entry.label}</span>
                        <span className={styles['sibling-count']}>
                          {formatCount(entry.chars)} / {formatCount(entry.bytes)} B
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              <p className={styles['budget-note']}>{t('instructions_budget_scope_note')}</p>
            </section>
          </>
        ) : null}
      </div>
    </SettingsPage>
  )
}
