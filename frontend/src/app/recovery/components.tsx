// Startup confirmation modal listing local sessions interrupted within the last
// 24 hours. Nothing resumes automatically until the user explicitly confirms.
import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react'
import { ModalPortal } from '../../components/ModalPortal'
import { useT } from '../../i18n'
import { useUpdateSnapshot } from '../update/components'
import type { InterruptedRecoveryItem, RecoveryInterruptReason, RecoveryTailStatus } from '../../../../contracts/session-recovery'
import {
  keepAllRecoveryItemsPaused,
  resumeSelectedRecoveryItems,
  setAllRecoveryItemsSelected,
  sessionRecoverySnapshot,
  subscribeSessionRecovery,
  toggleRecoveryItem,
  type SessionRecoveryUiSnapshot,
} from './store'
import styles from './recovery.module.css'

export function useSessionRecoverySnapshot(): SessionRecoveryUiSnapshot {
  return useSyncExternalStore(subscribeSessionRecovery, sessionRecoverySnapshot, sessionRecoverySnapshot)
}

function fill(template: string, values: Record<string, string>): string {
  let text = template
  for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(value)
  return text
}

function formatRelativeAge(interruptedAtMs: number, t: (key: string) => string): string {
  const diffMs = Math.max(0, Date.now() - interruptedAtMs)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return t('session_recovery_time_just_now')
  if (minutes < 60) return fill(t('session_recovery_time_minutes'), { count: String(minutes) })
  const hours = Math.min(24, Math.max(1, Math.floor(minutes / 60)))
  return fill(t('session_recovery_time_hours'), { count: String(hours) })
}

function reasonLabelKey(reason: RecoveryInterruptReason): string {
  switch (reason) {
    case 'update': return 'session_recovery_reason_update'
    case 'restart': return 'session_recovery_reason_restart'
    case 'quit': return 'session_recovery_reason_quit'
    default: return 'session_recovery_reason_crash'
  }
}

function statusMeta(status: RecoveryTailStatus): { labelKey: string; className: string } {
  if (status === 'failed') return { labelKey: 'session_recovery_status_failed', className: styles.statusFailed }
  if (status === 'unfinished') return { labelKey: 'session_recovery_status_unfinished', className: styles.statusUnfinished }
  return { labelKey: 'session_recovery_status_interrupted', className: styles.statusInterrupted }
}

function RestoreBadgeIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 10a6.5 6.5 0 1 0 1.9-4.6L3.5 7.3" />
      <path d="M3.5 3.6v3.7h3.7" />
      <path d="M10 6.8V10l2.2 1.4" />
    </svg>
  )
}

function useDialogFocus(onEscape: () => void, busy: boolean) {
  const container = useRef<HTMLDivElement>(null)
  const escapeRef = useRef(onEscape)
  const busyRef = useRef(busy)
  escapeRef.current = onEscape
  busyRef.current = busy

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusables = () => Array.from(
      container.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? [],
    )
    const autofocus = container.current?.querySelector<HTMLElement>('[data-autofocus="true"]:not(:disabled)')
    if (autofocus) autofocus.focus()
    else focusables()[0]?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) {
        event.preventDefault()
        event.stopPropagation()
        escapeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusables()
      const first = items[0]
      const last = items.at(-1)
      if (!first) { event.preventDefault(); return }
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (previous?.isConnected && !previous.matches(':disabled,[aria-disabled=true]')) previous.focus()
    }
  }, [])

  return container
}

function RecoveryRow({
  item,
  checked,
  disabled,
  onToggle,
}: {
  item: InterruptedRecoveryItem
  checked: boolean
  disabled: boolean
  onToggle: (sessionId: string) => void
}) {
  const t = useT()
  const title = item.title.trim() || t('session_recovery_untitled')
  const status = statusMeta(item.tailStatus)
  const ageLabel = formatRelativeAge(item.interruptedAtMs, t)

  return (
    <label
      className={`${styles.row} ${checked ? styles.rowSelected : ''} ${disabled ? styles.rowDisabled : ''}`}
      data-recovery-session-id={item.sessionId}
      data-selected={checked ? 'true' : 'false'}
    >
      <input
        type="checkbox"
        className={styles.checkbox}
        checked={checked}
        disabled={disabled}
        onChange={() => onToggle(item.sessionId)}
        aria-label={title}
      />
      <div className={styles.rowBody}>
        <div className={styles.rowTitleLine}>
          <span className={styles.rowTitle}>{title}</span>
          <span className={`${styles.statusPill} ${status.className}`}>{t(status.labelKey)}</span>
        </div>
        <div className={styles.metaRow}>
          <span className={styles.metaTag}>{t(reasonLabelKey(item.reason))}</span>
          {item.isBot && <span className={styles.metaTag}>{t('session_recovery_source_bot')}</span>}
          {item.projectName && (
            <>
              <span className={styles.metaDot} aria-hidden="true">·</span>
              <span className={styles.metaText}>{item.projectName}</span>
            </>
          )}
          <span className={styles.metaDot} aria-hidden="true">·</span>
          <span>{ageLabel}</span>
        </div>
        {item.error && (
          <p className={styles.rowError}>{fill(t('session_recovery_error_prefix'), { error: item.error })}</p>
        )}
      </div>
    </label>
  )
}

export function SessionRecoveryModal({ snapshot }: { snapshot: SessionRecoveryUiSnapshot }) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const selectAllRef = useRef<HTMLInputElement>(null)
  const count = snapshot.items.length
  const selectedCount = snapshot.selectedIds.length
  const allSelected = count > 0 && selectedCount === count
  const partiallySelected = selectedCount > 0 && selectedCount < count

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = partiallySelected
    }
  }, [partiallySelected])

  const onKeepPaused = useCallback(() => {
    if (snapshot.busy) return
    void keepAllRecoveryItemsPaused()
  }, [snapshot.busy])

  const onResumeSelected = useCallback(() => {
    if (snapshot.busy || selectedCount === 0) return
    void resumeSelectedRecoveryItems()
  }, [snapshot.busy, selectedCount])

  const onToggleAll = useCallback(() => {
    setAllRecoveryItemsSelected(!allSelected)
  }, [allSelected])

  const container = useDialogFocus(onKeepPaused, snapshot.busy)
  const titleText = count === 1
    ? t('session_recovery_title_one')
    : fill(t('session_recovery_title_many'), { count: String(count) })

  const resumeButtonLabel = snapshot.busy
    ? t('session_recovery_resuming')
    : count === 1
      ? t('session_recovery_resume_one')
      : fill(t('session_recovery_resume_selected'), { count: String(selectedCount) })

  return (
    <ModalPortal>
      <div className={styles.backdrop} data-surface="session-recovery-backdrop">
        <div
          className={styles.dialog}
          ref={container}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descId}
          data-surface="session-recovery"
        >
          <div className={styles.head}>
            <span className={styles.badge}>
              <RestoreBadgeIcon />
            </span>
            <div className={styles.headText}>
              <h2 className={styles.title} id={titleId}>{titleText}</h2>
              <p className={styles.subtitle} id={descId}>{t('session_recovery_subtitle')}</p>
            </div>
          </div>

          {count > 1 && (
            <div className={styles.toolbar}>
              <label className={styles.selectAllLabel}>
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  className={styles.checkbox}
                  checked={allSelected}
                  disabled={snapshot.busy}
                  onChange={onToggleAll}
                  data-action="recovery-select-all"
                />
                <span>{t('session_recovery_select_all')}</span>
              </label>
              <span className={styles.selectedCount}>
                {fill(t('session_recovery_selected_count'), {
                  selected: String(selectedCount),
                  total: String(count),
                })}
              </span>
            </div>
          )}

          <div className={`${styles.list} ${count === 1 ? styles.listCompact : ''}`} role="group" aria-label={titleText}>
            {snapshot.items.map(item => (
              <RecoveryRow
                key={item.sessionId}
                item={item}
                checked={snapshot.selectedIds.includes(item.sessionId)}
                disabled={snapshot.busy}
                onToggle={toggleRecoveryItem}
              />
            ))}
          </div>

          {snapshot.lastError && !snapshot.items.some(item => item.error) && (
            <p className={styles.errorBanner} role="alert">
              {fill(t('session_recovery_error_prefix'), { error: snapshot.lastError })}
            </p>
          )}

          <div className={styles.footer}>
            <p className={styles.hint}>{t('session_recovery_hint')}</p>
            <div className={styles.actions}>
              <button
                type="button"
                className="btn-sm"
                data-action="recovery-keep-paused"
                disabled={snapshot.busy}
                onClick={onKeepPaused}
              >
                {t('session_recovery_keep_paused')}
              </button>
              <button
                type="button"
                className="btn-sm btn-primary"
                data-action="recovery-resume-selected"
                data-autofocus="true"
                disabled={snapshot.busy || selectedCount === 0}
                onClick={onResumeSelected}
              >
                {resumeButtonLabel}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  )
}

export function SessionRecoveryOverlay() {
  const snapshot = useSessionRecoverySnapshot()
  const { surfaces, pendingConfirmation } = useUpdateSnapshot()
  if (surfaces.installingOverlay || pendingConfirmation) return null
  if (!snapshot.visible || snapshot.items.length === 0) return null
  return <SessionRecoveryModal snapshot={snapshot} />
}
