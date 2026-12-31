// Update presentations, reading one shared snapshot so no two surfaces can
// disagree about the phase:
//   - the persistent sidebar card for available, downloading, and ready offers,
//   - the centered installation hand-off, raised only once installation begins.
import { Fragment, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Icon } from '../../components/Icon'
import { ModalPortal } from '../../components/ModalPortal'
import { useT } from '../../i18n'
import { desktopDistribution, loadDesktopDistribution, subscribeDesktopDistribution } from '../distribution'
import { displayPercent, formatBytes, remainingTime, type UpdateProgress, type UpdateStatus } from './model'
import {
  checkForUpdate, deferUpdate, dismissAnnouncement, dismissSoftMinVersion,
  dismissStaleReadyReminder, downloadUpdate, installUpdate, openExternalNoticeUrl,
  respondInstallConfirmation, subscribeUpdate, updateSnapshot,
  type UpdateInstallConfirmation, type UpdateSnapshot,
} from './store'
import type { ClientAnnouncement } from './client-config'
import styles from './update.module.css'

export function useUpdateSnapshot(): UpdateSnapshot {
  return useSyncExternalStore(subscribeUpdate, updateSnapshot, updateSnapshot)
}

function fill(template: string, values: Record<string, string>): string {
  let text = template
  for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(value)
  return text
}

/**
 * Focus lands inside the dialog, Tab stays inside it, and focus returns to the
 * opener on close. Escape runs the surface's own dismissal when supplied.
 */
function useDialogFocus(onEscape?: () => void) {
  const container = useRef<HTMLDivElement>(null)
  const escape = useRef(onEscape)
  escape.current = onEscape
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const buttons = () => Array.from(container.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    const autofocus = container.current?.querySelector<HTMLButtonElement>('button[data-autofocus="true"]:not(:disabled)')
    if (autofocus) autofocus.focus()
    else if (buttons()[0]) buttons()[0]!.focus()
    else container.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && escape.current) {
        event.preventDefault(); event.stopPropagation(); escape.current()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = buttons()
      const first = focusable[0], last = focusable.at(-1)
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

function remainingShortLabel(progress: UpdateProgress | null | undefined, t: (key: string) => string): string {
  const value = remainingTime(progress?.bytesPerSecond ?? 0, progress?.transferred ?? 0, progress?.total ?? 0)
  if (value.kind === 'calculating') return t('update_time_calculating')
  const unit = value.kind === 'seconds'
    ? fill(t('update_time_seconds'), { count: String(value.count) })
    : value.kind === 'minutes'
      ? fill(t('update_time_minutes'), { count: String(value.count) })
      : fill(t('update_time_hours_minutes'), { hours: String(value.hours), minutes: String(value.minutes) })
  return fill(t('update_time_remaining_short'), { time: unit })
}

/** Squircle app badge anchoring the installation dialog to the Klaus brand mark. */
function UpdateAppBadge() {
  return (
    <span className={styles.appBadge} aria-hidden="true">
      <svg viewBox="0 0 48 48" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="3.3" strokeLinecap="round" strokeLinejoin="round">
        <path d="M24 5 38.5 13v16.5L24 37.5 18.5 42v-7.8L9.5 29.5V13Z" />
        <path d="M18 17.5 25.5 23 18 28.5M30.5 17v12" />
      </svg>
    </span>
  )
}

const INSTALL_STEPS = ['preparing', 'installing', 'restarting'] as const

/** Installation ends in a restart, so it explains the wait and offers no exit. */
export function UpdateInstallingOverlay({ status }: { status: UpdateStatus | null }) {
  const t = useT()
  const titleId = useId()
  const container = useDialogFocus()
  const percent = displayPercent(status?.progress)
  const version = status?.availableVersion ?? ''
  // The host reports its own milestones; the bar position picks the active step
  // so the labels and the bar can never disagree.
  const active = percent >= 97 ? 2 : percent >= 88 ? 1 : 0
  return <ModalPortal>
    <div className={styles.backdrop}>
      <div className={styles.dialog} ref={container} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} data-surface="update-installing">
        <div className={styles.head}>
          <UpdateAppBadge />
          <div className={styles.headText}>
            <h2 className={styles.title} id={titleId}>{version ? fill(t('update_installing_title_version'), { version }) : t('update_installing_title')}</h2>
            <p className={styles.subtitle}>{t('update_installing_body')}</p>
          </div>
        </div>
        <div className={styles.installBody}>
          <div className={styles.track} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t('update_installing_title')}>
            <div className={`${styles.fill} ${styles.fillActive}`} style={{ width: `${Math.max(8, percent)}%` }} />
          </div>
          <div className={styles.steps}>
            {INSTALL_STEPS.map((step, index) => {
              const done = index < active
              const current = index === active
              return (
                <Fragment key={step}>
                  {index > 0 && <span className={`${styles.stepConnector} ${index <= active ? styles.stepConnectorActive : ''}`} aria-hidden="true" />}
                  <div className={`${styles.step} ${done ? styles.stepDone : current ? styles.stepActive : ''}`}>
                    <span className={styles.stepMarker} aria-hidden="true">
                      {done ? (
                        <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M2.25 6.25 4.85 8.85 9.75 3.5" />
                        </svg>
                      ) : current ? (
                        <span className={styles.stepSpinner} />
                      ) : (
                        <span className={styles.stepDot} />
                      )}
                    </span>
                    <span className={styles.stepLabel}>{t(`update_step_${step}`)}</span>
                  </div>
                </Fragment>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  </ModalPortal>
}

/**
 * The persistent sidebar card: announces available updates when automatic
 * downloads are off, reports transfer progress quietly while downloading, and
 * offers the restart action once the download finishes.
 */
export function UpdateBanner({ status, surfaces, pending, downloadingPending = false }: {
  status: UpdateStatus | null
  surfaces: { banner: boolean }
  pending: boolean
  downloadingPending?: boolean
}) {
  const t = useT()
  const state = status?.state
  const available = state === 'available'
  const downloading = state === 'downloading'
  const version = status?.availableVersion ?? ''
  const progress = status?.progress ?? null
  const percent = displayPercent(progress)
  const onDownload = useCallback(() => { void downloadUpdate().catch(() => {}) }, [])
  const onInstall = useCallback(() => { void installUpdate() }, [])
  if (!surfaces.banner) return null
  const cardState = downloading ? 'downloading' : available ? 'available' : 'ready'
  const title = downloading
    ? (version ? fill(t('update_banner_downloading_version'), { version }) : t('update_banner_downloading'))
    : (version ? fill(t('update_banner_available'), { version }) : t('update_banner_ready'))
  return <div className={styles.banner} data-surface="update-banner" data-state={cardState}>
    <div className={styles.bannerHead}>
      <span className={styles.bannerArt} aria-hidden="true"><Icon name="sidebar-user-update" /></span>
      <div className={styles.bannerText}>
        <div className={styles.bannerTitleRow}>
          <div className={styles.bannerTitle}>{title}</div>
          {downloading && <span className={styles.bannerPercent}>{percent}%</span>}
        </div>
        {downloading ? (
          <div className={styles.bannerMeta}>
            <span className={styles.bannerSize}>{formatBytes(progress?.transferred ?? 0)} / {formatBytes(progress?.total ?? 0)}</span>
            <span className={styles.bannerEta}>· {remainingShortLabel(progress, t)}</span>
          </div>
        ) : (
          <div className={styles.bannerDesc}>
            {available ? t('update_banner_available_desc') : t('update_banner_ready_desc')}
          </div>
        )}
      </div>
    </div>
    {downloading ? (
      <div className={`${styles.track} ${styles.bannerTrack}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t('update_header_downloading')}>
        <div className={`${styles.fill} ${styles.fillActive}`} style={{ width: `${percent}%` }} />
      </div>
    ) : (
      <div className={styles.bannerActions}>
        {available
          ? <button type="button" className="btn-sm btn-primary" data-action="update-download" disabled={downloadingPending} onClick={onDownload}>{downloadingPending ? t('update_banner_downloading') : t('update_download_action')}</button>
          : <button type="button" className="btn-sm btn-primary" data-action="update-install" disabled={pending} onClick={onInstall}>{pending ? t('update_preparing') : t('update_restart')}</button>}
        <button type="button" className="btn-sm" data-action="update-later" disabled={available ? downloadingPending : pending} onClick={deferUpdate}>{t('update_later')}</button>
      </div>
    )}
  </div>
}

/**
 * In-app confirmation shown before restarting into a staged update when active
 * local sessions would be temporarily interrupted.
 */
export function UpdateConfirmInstallModal({ request }: { request: UpdateInstallConfirmation }) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const [distribution, setDistribution] = useState(desktopDistribution)
  const onCancel = useCallback(() => { respondInstallConfirmation(false) }, [])
  const onConfirm = useCallback(() => { respondInstallConfirmation(true) }, [])
  const container = useDialogFocus(onCancel)

  useEffect(() => {
    let cancelled = false
    const unsubscribe = subscribeDesktopDistribution(() => {
      if (!cancelled) setDistribution(desktopDistribution())
    })
    void loadDesktopDistribution().then(value => {
      if (!cancelled) setDistribution(value)
    }).catch(() => {})
    return () => { cancelled = true; unsubscribe() }
  }, [])

  const product = distribution.productName || 'Klaus'
  const count = Math.max(1, request.activeSessionCount)
  const cronCount = Math.max(0, request.activeCronCount ?? 0)
  const titleText = fill(t('update_confirm_install_title'), { product })
  const bodyKey = cronCount > 0
    ? (cronCount === 1 ? 'update_confirm_install_body_cron_one' : 'update_confirm_install_body_cron_many')
    : (count === 1 ? 'update_confirm_install_body_one' : 'update_confirm_install_body_many')
  const bodyText = fill(t(bodyKey), {
    count: String(count),
    cronCount: String(cronCount),
    version: request.version,
  })

  return <ModalPortal>
    <div className={styles.backdrop} onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <div
        className={styles.dialog}
        ref={container}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-surface="update-confirm-install"
      >
        <div className={styles.head}>
          <UpdateAppBadge />
          <div className={styles.headText}>
            <h2 className={styles.title} id={titleId}>{titleText}</h2>
            <p className={styles.subtitle} id={descId}>{bodyText}</p>
          </div>
        </div>
        <div className={styles.confirmActions}>
          <button type="button" className="btn-sm" data-action="update-confirm-cancel" onClick={onCancel}>{t('cancel')}</button>
          <button type="button" className="btn-sm btn-primary" data-action="update-confirm-proceed" data-autofocus="true" onClick={onConfirm}>{t('update_confirm_install_action')}</button>
        </div>
      </div>
    </div>
  </ModalPortal>
}

function useDesktopDistributionState() {
  const [distribution, setDistribution] = useState(desktopDistribution)
  useEffect(() => {
    let cancelled = false
    const unsubscribe = subscribeDesktopDistribution(() => {
      if (!cancelled) setDistribution(desktopDistribution())
    })
    void loadDesktopDistribution().then(value => {
      if (!cancelled) setDistribution(value)
    }).catch(() => {})
    return () => { cancelled = true; unsubscribe() }
  }, [])
  return distribution
}

/**
 * One-time explicit ready reminder surfaced when the client lags >= 2 versions
 * behind and the verified download has waited >= 48 hours without installation.
 */
export function UpdateStaleReminderModal({
  status,
  pending,
}: {
  status: UpdateStatus | null
  pending: boolean
}) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const version = status?.availableVersion ?? ''
  const current = status?.currentVersion ?? ''
  const onDismiss = useCallback(() => { dismissStaleReadyReminder() }, [])
  const onInstall = useCallback(() => {
    dismissStaleReadyReminder()
    void installUpdate()
  }, [])
  const container = useDialogFocus(onDismiss)

  return <ModalPortal>
    <div className={styles.backdrop} onClick={event => { if (event.target === event.currentTarget) onDismiss() }}>
      <div
        className={styles.dialog}
        ref={container}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-surface="update-stale-reminder"
      >
        <div className={styles.head}>
          <UpdateAppBadge />
          <div className={styles.headText}>
            <h2 className={styles.title} id={titleId}>{fill(t('update_stale_reminder_title'), { version })}</h2>
            <p className={styles.subtitle} id={descId}>{fill(t('update_stale_reminder_body'), { version, current })}</p>
          </div>
        </div>
        <div className={styles.confirmActions}>
          <button type="button" className="btn-sm" data-action="update-stale-later" disabled={pending} onClick={onDismiss}>
            {t('update_stale_reminder_later')}
          </button>
          <button type="button" className="btn-sm btn-primary" data-action="update-stale-install" data-autofocus="true" disabled={pending} onClick={onInstall}>
            {pending ? t('update_preparing') : t('update_restart')}
          </button>
        </div>
      </div>
    </div>
  </ModalPortal>
}

/**
 * Blocking modal raised only when `/api/client/config` explicitly reports a
 * hard minimum client version above the running build. Always exposes a direct
 * website download fallback so users can recover even when auto-update is off.
 */
export function UpdateMinVersionGateModal({
  currentVersion,
  minVersion,
  status,
  downloadRequested,
  installRequested,
}: {
  currentVersion: string
  minVersion: string
  status: UpdateStatus | null
  downloadRequested: boolean
  installRequested: boolean
}) {
  const t = useT()
  const titleId = useId()
  const descId = useId()
  const distribution = useDesktopDistributionState()
  const container = useDialogFocus()
  const state = status?.state ?? 'idle'
  const supported = status?.supported !== false
  const downloading = state === 'downloading'
  const downloaded = state === 'downloaded' && Boolean(status?.availableVersion)
  const available = state === 'available' && Boolean(status?.availableVersion)
  const checking = state === 'checking'
  const percent = displayPercent(status?.progress)
  const downloadUrl = `${distribution.siteUrl.replace(/\/+$/, '')}/download`

  const onPrimary = useCallback(() => {
    if (downloaded) { void installUpdate(); return }
    if (available) { void downloadUpdate(); return }
    if (supported) { void checkForUpdate(); return }
    openExternalNoticeUrl(downloadUrl)
  }, [available, downloadUrl, downloaded, supported])

  const onOpenWebsite = useCallback(() => { openExternalNoticeUrl(downloadUrl) }, [downloadUrl])

  const primaryLabel = downloaded
    ? (installRequested ? t('update_preparing') : t('update_restart'))
    : downloading
      ? `${t('update_banner_downloading')} ${percent}%`
      : available
        ? (downloadRequested ? t('update_banner_downloading') : t('update_download_action'))
        : checking
          ? t('update_checking_hint')
          : supported
            ? t('client_min_version_check')
            : t('client_min_version_open_download')

  const primaryDisabled = downloading || checking || downloadRequested || installRequested

  return <ModalPortal>
    <div className={styles.backdrop}>
      <div
        className={styles.dialog}
        ref={container}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-surface="min-version-hard"
      >
        <div className={styles.head}>
          <UpdateAppBadge />
          <div className={styles.headText}>
            <h2 className={styles.title} id={titleId}>{t('client_min_version_hard_title')}</h2>
            <p className={styles.subtitle} id={descId}>
              {fill(t('client_min_version_hard_body'), { current: currentVersion, minVersion })}
            </p>
          </div>
        </div>
        {downloading && (
          <div className={styles.installBody}>
            <div className={styles.track} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className={`${styles.fill} ${styles.fillActive}`} style={{ width: `${percent}%` }} />
            </div>
          </div>
        )}
        <div className={styles.confirmActions}>
          {supported && (
            <button type="button" className="btn-sm" data-action="min-version-website" onClick={onOpenWebsite}>
              {t('client_min_version_open_download')}
            </button>
          )}
          <button type="button" className="btn-sm btn-primary" data-action="min-version-update" data-autofocus="true" disabled={primaryDisabled} onClick={onPrimary}>
            {primaryLabel}
          </button>
        </div>
      </div>
    </div>
  </ModalPortal>
}

function AnnouncementRow({ announcement }: { announcement: ClientAnnouncement }) {
  const t = useT()
  const onOpenLink = useCallback(() => {
    if (announcement.url) openExternalNoticeUrl(announcement.url)
  }, [announcement.url])

  return (
    <div className={styles.noticeRow} data-surface="client-announcement" data-level={announcement.level} role="status">
      <span className={styles.noticeText}>{announcement.text}</span>
      <div className={styles.noticeActions}>
        {announcement.url && (
          <button type="button" className="btn-sm" data-action="announcement-link" onClick={onOpenLink}>
            {announcement.actionLabel || t('client_notice_learn_more')}
          </button>
        )}
        <button
          type="button"
          className={styles.noticeClose}
          data-action="announcement-dismiss"
          aria-label={t('client_notice_dismiss')}
          onClick={dismissAnnouncement}
        >
          ×
        </button>
      </div>
    </div>
  )
}

/**
 * Top-of-workspace strip hosting control-plane announcements and soft
 * minimum-version reminders. Renders nothing when neither is active.
 */
export function ClientNoticeStrip() {
  const t = useT()
  const distribution = useDesktopDistributionState()
  const { status, announcement, minVersion, minVersionSoftVisible, downloadRequested, installRequested } = useUpdateSnapshot()
  const state = status?.state ?? 'idle'
  const supported = status?.supported !== false
  const downloading = state === 'downloading'
  const downloaded = state === 'downloaded' && Boolean(status?.availableVersion)
  const available = state === 'available' && Boolean(status?.availableVersion)
  const checking = state === 'checking'
  const percent = displayPercent(status?.progress)
  const downloadUrl = `${distribution.siteUrl.replace(/\/+$/, '')}/download`

  const onSoftAction = useCallback(() => {
    if (downloaded) { void installUpdate(); return }
    if (available) { void downloadUpdate(); return }
    if (supported) { void checkForUpdate(); return }
    openExternalNoticeUrl(downloadUrl)
  }, [available, downloadUrl, downloaded, supported])

  if (!announcement && !minVersionSoftVisible) return null

  const softActionLabel = downloaded
    ? (installRequested ? t('update_preparing') : t('update_restart'))
    : downloading
      ? `${t('update_banner_downloading')} ${percent}%`
      : available
        ? (downloadRequested ? t('update_banner_downloading') : t('update_download_action'))
        : checking
          ? t('update_checking_hint')
          : supported
            ? t('client_min_version_check')
            : t('client_min_version_open_download')

  const softDisabled = downloading || checking || downloadRequested || installRequested

  return (
    <div className={styles.noticeStack} data-surface="client-notice-strip">
      {announcement && <AnnouncementRow announcement={announcement} />}
      {minVersionSoftVisible && minVersion.kind === 'soft' && (
        <div className={styles.noticeRow} data-surface="min-version-soft" data-level="warning" role="status">
          <span className={styles.noticeText}>
            {fill(t('client_min_version_soft_body'), {
              current: minVersion.currentVersion,
              minVersion: minVersion.minVersion,
            })}
          </span>
          <div className={styles.noticeActions}>
            <button type="button" className="btn-sm btn-primary" data-action="min-version-soft-update" disabled={softDisabled} onClick={onSoftAction}>
              {softActionLabel}
            </button>
            <button
              type="button"
              className={styles.noticeClose}
              data-action="min-version-soft-dismiss"
              aria-label={t('client_notice_dismiss')}
              onClick={dismissSoftMinVersion}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Modal installation hand-off, hard version gate, active-session confirmation, and stale reminder. */
export function UpdateOverlays() {
  const {
    status,
    surfaces,
    pendingConfirmation,
    minVersion,
    minVersionHardVisible,
    staleReadyReminder,
    downloadRequested,
    installRequested,
  } = useUpdateSnapshot()
  return <>
    {surfaces.installingOverlay && <UpdateInstallingOverlay status={status} />}
    {!surfaces.installingOverlay && minVersionHardVisible && minVersion.kind === 'hard' && (
      <UpdateMinVersionGateModal
        currentVersion={minVersion.currentVersion}
        minVersion={minVersion.minVersion}
        status={status}
        downloadRequested={downloadRequested}
        installRequested={installRequested}
      />
    )}
    {!surfaces.installingOverlay && !minVersionHardVisible && pendingConfirmation && (
      <UpdateConfirmInstallModal request={pendingConfirmation} />
    )}
    {!surfaces.installingOverlay && !minVersionHardVisible && !pendingConfirmation && staleReadyReminder && (
      <UpdateStaleReminderModal status={status} pending={installRequested} />
    )}
  </>
}
