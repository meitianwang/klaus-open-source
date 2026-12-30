import { useEffect, useState } from 'react'
import { useT } from '../../i18n'
import '../../i18n/bot-proactive-watch-messages'
import {
  DEFAULT_BOT_PROACTIVE_WATCH,
  isBotProactiveWatchActive,
  isProactiveWatchPrivateConnector,
  normalizeBotProactiveWatch,
  type BotDetail,
  type BotProactiveWatchCadence,
  type BotProactiveWatchPatch,
  type BotProactiveWatchSnapshot,
  type BotProactiveWatchTopic,
  type BotSystemConnectorSummary,
} from '../../../../shared/bots'
import { FieldInfoButton } from './FieldInfoButton'
import {
  muteBotProactiveWatch,
  runBotProactiveWatchNow,
  stopBotProactiveWatch,
  suggestBotProactiveWatchTopics,
} from './store'
import styles from './bot-proactive-watch.module.css'

function fmt(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  )
}

function formatShortTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

export interface BotProactiveWatchSectionProps {
  bot: Pick<BotDetail, 'id' | 'paused' | 'proactiveWatch'>
  snapshot: BotProactiveWatchSnapshot | undefined
  connectors: readonly BotSystemConnectorSummary[]
  onPatchConfig: (patch: BotProactiveWatchPatch) => void
  onSuggestTopics?: (botId: string) => Promise<{ topics: BotProactiveWatchTopic[] }>
  onRunNow?: (botId: string) => Promise<unknown>
  onStopRun?: (botId: string) => Promise<unknown>
  onMute?: (args: { botId: string; kind: 'topic' | 'domain'; value: string; label?: string; unmute?: boolean }) => Promise<unknown>
}

export function BotProactiveWatchSection({
  bot,
  snapshot,
  connectors,
  onPatchConfig,
  onSuggestTopics = suggestBotProactiveWatchTopics,
  onRunNow = runBotProactiveWatchNow,
  onStopRun = stopBotProactiveWatch,
  onMute = muteBotProactiveWatch,
}: BotProactiveWatchSectionProps) {
  const t = useT()
  const config = normalizeBotProactiveWatch(bot.proactiveWatch ?? DEFAULT_BOT_PROACTIVE_WATCH)
  const [draftTopics, setDraftTopics] = useState<BotProactiveWatchTopic[]>(config.topics)
  const [suggesting, setSuggesting] = useState(false)
  const [runBusy, setRunBusy] = useState(false)
  const [customQuery, setCustomQuery] = useState('')

  useEffect(() => {
    setDraftTopics(normalizeBotProactiveWatch(bot.proactiveWatch).topics)
  }, [bot.id, bot.proactiveWatch])

  const active = isBotProactiveWatchActive(config)
  const running = Boolean(snapshot?.running) || runBusy
  const needsConfirm = config.on && config.confirmedAt === null
  const enabledDraftCount = draftTopics.filter(item => item.enabled).length

  const privateConnectors = connectors.filter(
    c => c.enabledForBot && isProactiveWatchPrivateConnector(c.id),
  )

  const handleToggleOn = async (nextOn: boolean) => {
    if (!nextOn) {
      onPatchConfig({ on: false })
      return
    }
    if (draftTopics.length === 0) {
      setSuggesting(true)
      try {
        const res = await onSuggestTopics(bot.id)
        const extracted = Array.isArray(res?.topics) ? res.topics : []
        setDraftTopics(extracted)
        onPatchConfig({
          on: true,
          confirmedAt: null,
          topics: extracted,
        })
      } catch {
        onPatchConfig({ on: true, confirmedAt: null })
      } finally {
        setSuggesting(false)
      }
      return
    }
    onPatchConfig({
      on: true,
      confirmedAt: config.confirmedAt,
      topics: draftTopics,
    })
  }

  const handleSuggestTopics = async () => {
    if (suggesting) return
    setSuggesting(true)
    try {
      const res = await onSuggestTopics(bot.id)
      const extracted = Array.isArray(res?.topics) ? res.topics : []
      setDraftTopics(extracted)
      onPatchConfig({ topics: extracted })
    } finally {
      setSuggesting(false)
    }
  }

  const handleConfirmEnable = () => {
    if (enabledDraftCount === 0) return
    onPatchConfig({
      on: true,
      confirmedAt: Date.now(),
      topics: draftTopics,
    })
  }

  const handleToggleTopic = (topicId: string) => {
    const next = draftTopics.map(item =>
      item.id === topicId ? { ...item, enabled: !item.enabled } : item,
    )
    setDraftTopics(next)
    onPatchConfig({ topics: next })
  }

  const handleRemoveTopic = (topicId: string) => {
    const next = draftTopics.filter(item => item.id !== topicId)
    setDraftTopics(next)
    onPatchConfig({ topics: next })
  }

  const handleAddCustomTopic = () => {
    const q = customQuery.trim()
    if (!q) return
    const next: BotProactiveWatchTopic[] = [
      ...draftTopics,
      {
        id: `topic-custom-${Date.now().toString(36)}`,
        title: q.slice(0, 60),
        kind: 'custom',
        query: q,
        fingerprints: { repos: [], domains: [], keywords: [q.slice(0, 48)] },
        enabled: true,
      },
    ]
    setDraftTopics(next)
    setCustomQuery('')
    onPatchConfig({ topics: next })
  }

  const handleCadenceChange = (cadence: BotProactiveWatchCadence) => {
    onPatchConfig({ cadence })
  }

  const handleTogglePrivateConnector = (connectorId: string, checked: boolean) => {
    const current = new Set(config.sources.privateConnectors)
    if (checked) current.add(connectorId)
    else current.delete(connectorId)
    onPatchConfig({
      sources: {
        privateConnectors: [...current],
      },
    })
  }

  const handleRunOrStop = async () => {
    if (running) {
      await onStopRun(bot.id).catch(() => {})
      setRunBusy(false)
      return
    }
    setRunBusy(true)
    try {
      await onRunNow(bot.id)
    } finally {
      setRunBusy(false)
    }
  }

  const outcomeLabel = (): string | null => {
    if (!snapshot?.lastOutcome) return null
    switch (snapshot.lastOutcome) {
      case 'quiet_no_new_signals':
      case 'quiet_below_threshold':
        return t('bots_watch_outcome_quiet')
      case 'delivered':
        return t('bots_watch_outcome_delivered')
      case 'failed':
        return t('bots_watch_outcome_failed')
      case 'stopped':
        return t('bots_watch_outcome_stopped')
      case 'skipped_budget':
        return t('bots_watch_outcome_budget')
    }
  }

  return (
    <div className={styles.section} data-bot-proactive-watch-section="true">
      <div className={styles.headerRow}>
        <div className={styles.titleGroup}>
          <span className={styles.title}>{t('bots_watch_title')}</span>
          <FieldInfoButton
            label={t('bots_watch_title')}
            items={[t('bots_watch_info')]}
          />
          {active && (
            <span className={`${styles.badge} ${styles.badgeActive}`} data-proactive-watch-status="active">
              {t('bots_watch_confirmed_badge')}
            </span>
          )}
          {needsConfirm && (
            <span className={`${styles.badge} ${styles.badgePending}`} data-proactive-watch-status="pending">
              {t('bots_watch_pending_badge')}
            </span>
          )}
        </div>
        <input
          type="checkbox"
          className={styles.switchInput}
          aria-label={t('bots_watch_title')}
          data-proactive-watch-toggle="true"
          checked={config.on}
          onChange={e => {
            void handleToggleOn(e.currentTarget.checked)
          }}
        />
      </div>

      {snapshot?.autoDisabledReason && !config.on && (
        <div className={styles.warnBanner} data-proactive-watch-autodisabled="true">
          {t('bots_watch_auto_disabled')}
        </div>
      )}

      {config.on && (
        <div className={styles.body}>
          {needsConfirm && (
            <div className={styles.confirmBanner} data-proactive-watch-confirm-banner="true">
              <span>{t('bots_watch_confirm_banner')}</span>
              <button
                type="button"
                className={styles.primaryBtn}
                data-proactive-watch-confirm-btn="true"
                disabled={enabledDraftCount === 0}
                onClick={handleConfirmEnable}
              >
                {t('bots_watch_confirm_btn')}
              </button>
            </div>
          )}

          <div className={styles.cadenceRow} role="group" aria-label={t('bots_watch_title')}>
            <button
              type="button"
              className={`${styles.cadenceBtn} ${config.cadence === 'daily' ? styles.cadenceBtnActive : ''}`}
              data-proactive-watch-cadence="daily"
              onClick={() => handleCadenceChange('daily')}
            >
              {t('bots_watch_cadence_daily')}
            </button>
            <button
              type="button"
              className={`${styles.cadenceBtn} ${config.cadence === 'twice-daily' ? styles.cadenceBtnActive : ''}`}
              data-proactive-watch-cadence="twice-daily"
              onClick={() => handleCadenceChange('twice-daily')}
            >
              {t('bots_watch_cadence_twice')}
            </button>
          </div>

          <div className={styles.subHeadingRow}>
            <span className={styles.subHeading}>{t('bots_watch_topics_heading')}</span>
            <button
              type="button"
              className={styles.inlineBtn}
              data-proactive-watch-suggest-btn="true"
              disabled={suggesting}
              onClick={() => {
                void handleSuggestTopics()
              }}
            >
              {suggesting ? t('bots_watch_suggesting') : t('bots_watch_suggest_btn')}
            </button>
          </div>

          {draftTopics.length === 0 ? (
            <div className={styles.mutedText}>{t('bots_watch_topics_empty')}</div>
          ) : (
            <div className={styles.topicList}>
              {draftTopics.map(topic => (
                <div key={topic.id} className={styles.topicRow} data-proactive-watch-topic={topic.id}>
                  <label className={styles.topicMain}>
                    <input
                      type="checkbox"
                      checked={topic.enabled}
                      aria-label={fmt(t('bots_watch_topic_toggle_aria'), { title: topic.title })}
                      onChange={() => handleToggleTopic(topic.id)}
                    />
                    <div className={styles.topicText}>
                      <span className={styles.topicTitle}>{topic.title}</span>
                      {(topic.fingerprints.repos.length > 0 || topic.fingerprints.domains.length > 0) && (
                        <div className={styles.topicFingerprints}>
                          {topic.fingerprints.repos.map(repo => (
                            <span key={repo} className={styles.fpPill}>{repo}</span>
                          ))}
                          {topic.fingerprints.domains.map(domain => (
                            <span key={domain} className={styles.fpPill}>{domain}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </label>
                  <div className={styles.topicActions}>
                    <button
                      type="button"
                      className={styles.inlineBtn}
                      data-proactive-watch-mute-topic={topic.id}
                      onClick={() => {
                        void onMute({ botId: bot.id, kind: 'topic', value: topic.id, label: topic.title })
                      }}
                    >
                      {t('bots_watch_topic_mute')}
                    </button>
                    <button
                      type="button"
                      className={styles.inlineBtn}
                      aria-label={fmt(t('bots_watch_topic_remove_aria'), { title: topic.title })}
                      onClick={() => handleRemoveTopic(topic.id)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className={styles.addTopicRow}>
            <input
              type="text"
              className={styles.textInput}
              value={customQuery}
              placeholder={t('bots_watch_topic_add_placeholder')}
              onChange={e => setCustomQuery(e.currentTarget.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddCustomTopic()
                }
              }}
            />
            <button type="button" className={styles.inlineBtn} onClick={handleAddCustomTopic}>
              {t('bots_watch_topic_add_btn')}
            </button>
          </div>

          <div className={styles.sourceList}>
            <span className={styles.subHeading}>{t('bots_watch_sources_heading')}</span>
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                data-proactive-watch-source="publicWeb"
                checked={config.sources.publicWeb}
                onChange={e => onPatchConfig({ sources: { publicWeb: e.currentTarget.checked } })}
              />
              <span>{t('bots_watch_source_public_web')}</span>
            </label>
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                data-proactive-watch-source="githubReadOnly"
                checked={config.sources.githubReadOnly}
                onChange={e => onPatchConfig({ sources: { githubReadOnly: e.currentTarget.checked } })}
              />
              <span>{t('bots_watch_source_github')}</span>
            </label>
            <label className={styles.checkRow}>
              <input
                type="checkbox"
                data-proactive-watch-source="emailReadOnly"
                checked={config.sources.emailReadOnly}
                onChange={e => onPatchConfig({ sources: { emailReadOnly: e.currentTarget.checked } })}
              />
              <span>{t('bots_watch_source_email')}</span>
            </label>

            <div className={styles.privateBox}>
              <span className={styles.subHeading}>{t('bots_watch_source_private_heading')}</span>
              {privateConnectors.length === 0 ? (
                <span className={styles.mutedText}>{t('bots_watch_source_private_empty')}</span>
              ) : (
                privateConnectors.map(conn => {
                  const checked = config.sources.privateConnectors.includes(conn.id.toLowerCase())
                  return (
                    <label key={conn.id} className={styles.checkRow}>
                      <input
                        type="checkbox"
                        data-proactive-watch-private-connector={conn.id}
                        checked={checked}
                        onChange={e => handleTogglePrivateConnector(conn.id.toLowerCase(), e.currentTarget.checked)}
                      />
                      <span>{conn.title}</span>
                    </label>
                  )
                })
              )}
            </div>
          </div>

          {snapshot && snapshot.activeMutes.length > 0 && (
            <div className={styles.sourceList}>
              <span className={styles.subHeading}>{t('bots_watch_mutes_heading')}</span>
              <div className={styles.muteChips}>
                {snapshot.activeMutes.map(entry => (
                  <span key={`${entry.kind}:${entry.value}`} className={styles.muteChip}>
                    <span>{entry.label || entry.value}</span>
                    <button
                      type="button"
                      className={styles.inlineBtn}
                      onClick={() => {
                        void onMute({
                          botId: bot.id,
                          kind: entry.kind,
                          value: entry.value,
                          unmute: true,
                        })
                      }}
                    >
                      {t('bots_watch_unmute')}
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className={styles.footerRow}>
            <button
              type="button"
              className={styles.inlineBtn}
              data-proactive-watch-action={running ? 'stop' : 'run'}
              disabled={!running && enabledDraftCount === 0}
              onClick={() => {
                void handleRunOrStop()
              }}
            >
              {running ? t('bots_watch_stop') : t('bots_watch_run_now')}
            </button>
            {running && <span className={styles.mutedText}>{t('bots_watch_running')}</span>}
            {!running && snapshot?.lastRunAt && (
              <span className={styles.mutedText}>
                {fmt(t('bots_watch_last_run'), { time: formatShortTime(snapshot.lastRunAt) })}
                {outcomeLabel() ? ` · ${outcomeLabel()}` : ''}
              </span>
            )}
            {!running && snapshot?.nextAt && (
              <span className={styles.mutedText}>
                {fmt(t('bots_watch_next_slot'), { time: formatShortTime(snapshot.nextAt) })}
              </span>
            )}
          </div>

          {snapshot && (
            <div className={styles.mutedText} data-proactive-watch-budget="true">
              {fmt(t('bots_watch_daily_budget'), {
                action: snapshot.dailyUsage.needsActionSent,
                maxAction: snapshot.limits.maxNeedsActionPerDay,
                good: snapshot.dailyUsage.goodNewsSent,
                maxGood: snapshot.limits.maxGoodNewsPerDay,
              })}
            </div>
          )}

          <div className={styles.mutedText}>{t('bots_watch_safety_note')}</div>
        </div>
      )}
    </div>
  )
}
