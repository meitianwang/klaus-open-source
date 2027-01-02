import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DropdownSelect } from '../../components/DropdownSelect'
import { useT } from '../../i18n'
import { SettingsPage } from './kv'
import { settingsErrorText } from './settings-error-text'
import {
  assessGlobalInstructionShrink,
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
  const [pendingSwitch, setPendingSwitch] = useState<{ kind: 'global' | 'project'; projectRoot?: string } | null>(null)
  const [confirmingShrink, setConfirmingShrink] = useState(false)

  const requestSeq = useRef(0)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const controlled = Boolean(props.initialSnapshot)

  const isDirty = snapshot !== null && draft !== snapshot.content

  useEffect(() => () => {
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
    setConfirmingShrink(false)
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
    setConfirmingShrink(false)
    setScopeKind(next.kind)
    if (next.kind === 'project' && next.projectRoot !== undefined) setSelectedProject(next.projectRoot)
  }

  const budget = useMemo(() => {
    if (!snapshot) return null
    return computeInstructionBudget(draft, snapshot.otherEntries, snapshot.fallback, snapshot.limits)
  }, [draft, snapshot])

  const shrinkWarning = useMemo(
    () => assessGlobalInstructionShrink(snapshot, draft),
    [snapshot, draft],
  )

  const handleSave = useCallback(async (confirmedShrink = false) => {
    if (!snapshot || saving || !isDirty) return
    if (budget?.fileTooLargeToSave) {
      setError(t('instructions_budget_too_large_save'))
      return
    }
    if (shrinkWarning && !confirmedShrink) {
      setConfirmingShrink(true)
      return
    }
    setConfirmingShrink(false)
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
        if (reply && reply.code === 'TOO_LARGE') {
          setError(t('instructions_budget_too_large_save'))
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
  }, [snapshot, saving, isDirty, budget, shrinkWarning, draft, t])

  const handleDiscard = () => {
    if (!snapshot) return
    setDraft(snapshot.content)
    setError('')
    setPendingSwitch(null)
    setConfirmingShrink(false)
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

  const displayError = error || (budget?.fileTooLargeToSave ? t('instructions_budget_too_large_save') : '')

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
              <DropdownSelect
                className={styles['project-select']}
                ariaLabel={t('instructions_scope_project_group')}
                value={selectedProject}
                disabled={saving}
                items={projects.map(project => ({ value: project.path, label: project.name }))}
                onChange={value => requestSwitch('project', value)}
              />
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
          <section className={styles.card}>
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

            {displayError && (
              <div className={`${styles['notice-box']} ${styles['notice-danger']}`} role="alert">
                <div className={styles['notice-copy']}>
                  <div className={styles['notice-text']}>{displayError}</div>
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

            <div className={styles['editor-field']}>
              <textarea
                id="instructions-editor-input"
                className={styles.textarea}
                aria-label={t('instructions_editor_label')}
                spellCheck={false}
                disabled={saving}
                value={draft}
                placeholder={t('instructions_editor_placeholder')}
                onChange={event => {
                  setDraft(event.target.value)
                  if (error) setError('')
                  if (savedNotice) setSavedNotice(false)
                  if (confirmingShrink) setConfirmingShrink(false)
                }}
                onKeyDown={event => {
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault()
                    void handleSave(false)
                  }
                }}
              />
            </div>

            {confirmingShrink && shrinkWarning && (
              <div
                className={`${styles['notice-box']} ${styles['notice-warning']}`}
                role="alert"
                data-instructions-shrink-confirm={shrinkWarning.kind}
              >
                <div className={styles['notice-copy']}>
                  <div className={styles['notice-title']}>
                    {t(shrinkWarning.kind === 'clear' ? 'instructions_shrink_clear_title' : 'instructions_shrink_large_title')}
                  </div>
                  <div className={styles['notice-text']}>
                    {(shrinkWarning.kind === 'clear'
                      ? t('instructions_shrink_clear_body')
                      : t('instructions_shrink_large_body')
                    )
                      .replace('{prev}', formatCount(shrinkWarning.previousChars))
                      .replace('{next}', formatCount(shrinkWarning.nextChars))
                      .replace('{percent}', String(shrinkWarning.removedPercent))}
                  </div>
                </div>
                <div className={styles['notice-actions']}>
                  <button
                    type="button"
                    className="btn-sm"
                    disabled={saving}
                    onClick={() => setConfirmingShrink(false)}
                  >
                    {t('cancel')}
                  </button>
                  <button
                    type="button"
                    className="btn-sm btn-primary"
                    disabled={saving}
                    onClick={() => void handleSave(true)}
                  >
                    {t('instructions_shrink_confirm_save')}
                  </button>
                </div>
              </div>
            )}

            <div className={styles['footer-bar']}>
              <div className={styles['footer-status']}>
                {saving
                  ? t('instructions_saving')
                  : savedNotice
                    ? <span className={styles['footer-saved']}>{t('instructions_saved_toast')}</span>
                    : statusBadge
                      ? <span className={`${styles['status-badge']} ${statusBadge.cls}`}>{statusBadge.label}</span>
                      : null}
              </div>
              <div className={styles['footer-actions']}>
                <button type="button" className="btn-sm" disabled={saving || loading} onClick={handleReload}>
                  {t('instructions_reload')}
                </button>
                <button type="button" className="btn-sm" disabled={!isDirty || saving} onClick={handleDiscard}>
                  {t('instructions_discard')}
                </button>
                <button
                  type="button"
                  className="btn-sm btn-primary"
                  disabled={!isDirty || saving || budget.fileTooLargeToSave}
                  onClick={() => void handleSave(false)}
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
        ) : null}
      </div>
    </SettingsPage>
  )
}
