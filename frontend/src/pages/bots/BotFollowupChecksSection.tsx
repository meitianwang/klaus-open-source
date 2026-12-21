import { Fragment, useState } from 'react'
import { intlLocale, useT } from '../../i18n'
import '../../i18n/bot-followup-check-messages'
import type {
  BotDetail,
  BotFollowupCheckSummary,
  BotFollowupChecksSnapshot,
} from '../../../../shared/bots'
import { cancelBotFollowupCheck } from './store'
import styles from './bot-followup-checks.module.css'

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function fmt(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  )
}

export function formatFollowupTimestamp(
  timestampMs: number,
  nowMs: number,
  t: (key: string) => string,
): string {
  const target = new Date(timestampMs)
  const now = new Date(nowMs)
  const hhmm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()
  const dayDiff = Math.round((startOfTarget - startOfToday) / (24 * 60 * 60 * 1000))

  if (dayDiff === 0) return hhmm
  if (dayDiff === 1) return fmt(t('bots_followup_tomorrow'), { time: hhmm })

  try {
    const dateLabel = new Intl.DateTimeFormat(intlLocale(), {
      month: 'short',
      day: 'numeric',
    }).format(target)
    return `${dateLabel} ${hhmm}`
  } catch {
    return `${target.getMonth() + 1}/${target.getDate()} ${hhmm}`
  }
}

export interface BotFollowupChecksSectionProps {
  bot: Pick<BotDetail, 'id' | 'paused'>
  followupChecks: BotFollowupChecksSnapshot | undefined
  nowMs?: number
  onCancelCheck?: (botId: string, checkId: string) => Promise<unknown>
  onError?: (error: unknown) => void
}

export function BotFollowupChecksSection({
  bot,
  followupChecks,
  nowMs,
  onCancelCheck = cancelBotFollowupCheck,
  onError,
}: BotFollowupChecksSectionProps) {
  const t = useT()
  const [cancelingIds, setCancelingIds] = useState<Record<string, boolean>>({})
  const pending = followupChecks?.pending ?? []
  const referenceNow = nowMs ?? Date.now()

  const handleCancel = async (item: BotFollowupCheckSummary) => {
    if (cancelingIds[item.id]) return
    setCancelingIds(prev => ({ ...prev, [item.id]: true }))
    try {
      await onCancelCheck(bot.id, item.id)
    } catch (error) {
      onError?.(error)
    } finally {
      setCancelingIds(prev => {
        const next = { ...prev }
        delete next[item.id]
        return next
      })
    }
  }

  return (
    <section className={styles.section} data-bot-followup-checks-section="true">
      <div className={styles.head}>
        <div className={styles.titleRow}>
          <span className={styles.sectionTitle}>{t('bots_followup_title')}</span>
          {pending.length > 0 && (
            <span className={styles.countPill} data-followup-pending-count={pending.length}>
              {pending.length}
            </span>
          )}
        </div>
      </div>

      {pending.length === 0 ? (
        <div className={styles.empty} data-followup-empty="true">
          {t('bots_followup_empty')}
        </div>
      ) : (
        <div className={styles.stack}>
          {pending.map(item => {
            const isRunning = item.status === 'running'
            const isCanceling = Boolean(cancelingIds[item.id])
            const statusClass = isRunning
              ? `${styles.statusTag} ${styles.statusRunning}`
              : bot.paused
                ? `${styles.statusTag} ${styles.statusPaused}`
                : styles.statusTag
            const statusLabel = isRunning
              ? t('bots_followup_status_running')
              : bot.paused
                ? t('bots_followup_status_paused')
                : t('bots_followup_status_pending')

            const nextLabel = isRunning
              ? t('bots_followup_next_running')
              : bot.paused
                ? t('bots_followup_next_paused')
                : item.nextCheckAt && item.nextCheckAt > referenceNow
                  ? fmt(t('bots_followup_next_label'), {
                      time: formatFollowupTimestamp(item.nextCheckAt, referenceNow, t),
                    })
                  : t('bots_followup_next_due')

            const remainingLabel = fmt(t('bots_followup_remaining'), {
              remaining: item.remainingChecks,
              max: item.maxChecks,
            })
            const expiresLabel = fmt(t('bots_followup_expires'), {
              time: formatFollowupTimestamp(item.expiresAt, referenceNow, t),
            })

            const metaSegments = [nextLabel, remainingLabel, expiresLabel]

            return (
              <div
                key={item.id}
                className={styles.card}
                data-followup-check-card={item.id}
                data-followup-check-status={item.status}
              >
                <div className={styles.cardTop}>
                  <div className={styles.cardTitleGroup}>
                    <span className={statusClass}>
                      {isRunning ? (
                        <span className={styles.spinRing} aria-hidden="true" />
                      ) : (
                        <span className={styles.statusDot} aria-hidden="true" />
                      )}
                      <span>{statusLabel}</span>
                    </span>
                    <span className={styles.cardTitle}>{item.title}</span>
                  </div>

                  <button
                    type="button"
                    className={styles.cancelBtn}
                    disabled={isCanceling}
                    aria-label={fmt(t('bots_followup_cancel_aria'), { title: item.title })}
                    data-followup-cancel-btn={item.id}
                    onClick={() => void handleCancel(item)}
                  >
                    {t(isCanceling ? 'bots_followup_canceling' : 'bots_followup_cancel')}
                  </button>
                </div>

                <div className={styles.metaRow}>
                  {metaSegments.map((segment, index) => (
                    <Fragment key={index}>
                      {index > 0 && (
                        <span className={styles.metaDivider} aria-hidden="true">
                          ·
                        </span>
                      )}
                      <span className={styles.metaItem}>{segment}</span>
                    </Fragment>
                  ))}
                </div>

                {item.lastSummary && (
                  <div className={styles.lastNote}>
                    {fmt(t('bots_followup_last_note'), { summary: item.lastSummary })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
