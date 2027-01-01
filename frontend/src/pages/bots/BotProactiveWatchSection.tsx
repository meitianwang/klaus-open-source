import { useEffect, useMemo, useState } from 'react'
import { AsyncButtonContent, useAsyncKeySet } from '../../components/AsyncAction'
import { Icon } from '../../components/Icon'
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
  notifyBotActionErrorOnce,
  runBotProactiveWatchNow,
  stopBotProactiveWatch,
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

interface WatchSwitchProps {
  checked: boolean
  ariaLabel: string
  size?: 'md' | 'sm'
  disabled?: boolean
  dataAttrs?: Record<string, string>
  onToggle: (next: boolean) => void
}

function WatchSwitch({
  checked,
  ariaLabel,
  size = 'md',
  disabled = false,
  dataAttrs,
  onToggle,
}: WatchSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`${styles.switchBtn} ${size === 'sm' ? styles.switchSm : styles.switchMd}${checked ? ` ${styles.switchOn}` : ''}`}
      onClick={e => {
        e.stopPropagation()
        if (!disabled) onToggle(!checked)
      }}
      {...dataAttrs}
    >
      <span className={styles.switchThumb} aria-hidden="true" />
    </button>
  )
}

export interface BotProactiveWatchSectionProps {
  bot: Pick<BotDetail, 'id' | 'paused' | 'proactiveWatch'>
  snapshot: BotProactiveWatchSnapshot | undefined
  connectors: readonly BotSystemConnectorSummary[]
  onPatchConfig: (patch: BotProactiveWatchPatch) => void
  onRunNow?: (botId: string) => Promise<unknown>
  onStopRun?: (botId: string) => Promise<unknown>
  onMute?: (args: { botId: string; kind: 'topic' | 'domain'; value: string; label?: string; unmute?: boolean }) => Promise<unknown>
  /** Optional initial disclosure overrides (used by tests & visual verification harnesses). */
  initialMoreOpen?: boolean
  initialExtrasOpen?: boolean
}

export function BotProactiveWatchSection({
  bot,
  snapshot,
  connectors,
  onPatchConfig,
  onRunNow = runBotProactiveWatchNow,
  onStopRun = stopBotProactiveWatch,
  onMute = muteBotProactiveWatch,
  initialMoreOpen = false,
  initialExtrasOpen = false,
}: BotProactiveWatchSectionProps) {
  const t = useT()
  const config = normalizeBotProactiveWatch(bot.proactiveWatch ?? DEFAULT_BOT_PROACTIVE_WATCH)
  const [runBusy, setRunBusy] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const unmuteActions = useAsyncKeySet()
  const [moreOpen, setMoreOpen] = useState(initialMoreOpen)
  const [extrasOpen, setExtrasOpen] = useState(initialExtrasOpen)
  const [customQuery, setCustomQuery] = useState('')

  useEffect(() => {
    setMoreOpen(initialMoreOpen)
    setExtrasOpen(initialExtrasOpen)
  }, [bot.id, initialMoreOpen, initialExtrasOpen])

  const active = isBotProactiveWatchActive(config)
  const running = Boolean(snapshot?.running) || runBusy

  const privateConnectors = useMemo(
    () => connectors.filter(c => c.enabledForBot && isProactiveWatchPrivateConnector(c.id)),
    [connectors],
  )

  const customTopics = useMemo(
    () => config.topics.filter(item => item.kind === 'custom' && item.enabled),
    [config.topics],
  )

  const activeMutes = snapshot?.activeMutes ?? []

  const handleToggleOn = (nextOn: boolean) => {
    if (!nextOn) {
      setMoreOpen(false)
      setExtrasOpen(false)
    }
    onPatchConfig({ on: nextOn })
  }

  const handleCadenceChange = (cadence: BotProactiveWatchCadence) => {
    if (cadence === config.cadence) return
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

  const handleAddCustomKeyword = () => {
    const q = customQuery.trim()
    if (!q) return
    const nextTopic: BotProactiveWatchTopic = {
      id: `topic-custom-${Date.now().toString(36)}`,
      title: q.slice(0, 60),
      kind: 'custom',
      query: q,
      fingerprints: { repos: [], domains: [], keywords: [q.slice(0, 48)] },
      enabled: true,
    }
    onPatchConfig({ topics: [...config.topics, nextTopic] })
    setCustomQuery('')
  }

  const handleRemoveCustomKeyword = (topicId: string) => {
    const next = config.topics.filter(item => item.id !== topicId)
    onPatchConfig({ topics: next })
  }

  const handleRunOrStop = async () => {
    if (running) {
      if (stopBusy) return
      setStopBusy(true)
      try {
        await onStopRun(bot.id)
      } catch (error) {
        notifyBotActionErrorOnce(error)
      } finally {
        setStopBusy(false)
        setRunBusy(false)
      }
      return
    }
    setRunBusy(true)
    try {
      await onRunNow(bot.id)
    } catch (error) {
      notifyBotActionErrorOnce(error)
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

  const cadenceTimeLabel = config.cadence === 'twice-daily'
    ? t('bots_watch_cadence_twice_time')
    : t('bots_watch_cadence_daily_time')

  const renderPrimaryStatusLine = () => {
    if (running) {
      return t('bots_watch_running')
    }
    if (snapshot?.lastRunAt) {
      const deliveredToday = snapshot.dailyUsage.needsActionSent + snapshot.dailyUsage.goodNewsSent
      if (snapshot.lastOutcome === 'delivered' && deliveredToday > 0) {
        return fmt(t('bots_watch_last_run_delivered'), {
          time: formatShortTime(snapshot.lastRunAt),
          count: deliveredToday,
        })
      }
      const outcome = outcomeLabel()
      if (outcome) {
        return fmt(t('bots_watch_last_run_outcome'), {
          time: formatShortTime(snapshot.lastRunAt),
          outcome,
        })
      }
    }
    return config.cadence === 'twice-daily'
      ? t('bots_watch_on_desc_twice')
      : t('bots_watch_on_desc_daily')
  }

  const extrasSummary = (() => {
    const parts: string[] = []
    if (activeMutes.length > 0) {
      parts.push(fmt(t('bots_watch_extras_muted_count'), { count: activeMutes.length }))
    }
    if (customTopics.length > 0) {
      parts.push(fmt(t('bots_watch_extras_custom_count'), { count: customTopics.length }))
    }
    return parts.length > 0 ? parts.join(' · ') : t('bots_watch_extras_optional')
  })()

  return (
    <div className={styles.card} data-bot-proactive-watch-section="true">
      <div className={styles.headerRow}>
        <div className={styles.titleGroup}>
          <span className={styles.title}>{t('bots_watch_title')}</span>
          <FieldInfoButton
            label={t('bots_watch_title')}
            infoKey="bot-proactive-watch-info"
            items={[
              {
                title: t('bots_watch_info_auto_title'),
                body: t('bots_watch_info_auto_body'),
              },
              {
                title: t('bots_watch_info_safety_title'),
                body: t('bots_watch_info_safety_body'),
              },
            ]}
          />
        </div>
        <WatchSwitch
          size="md"
          checked={config.on}
          ariaLabel={t('bots_watch_title')}
          dataAttrs={{ 'data-proactive-watch-toggle': 'true' }}
          onToggle={handleToggleOn}
        />
      </div>

      {/* State 1: OFF (zero-config single switch) */}
      {!config.on && (
        <div data-proactive-watch-state="off">
          {snapshot?.autoDisabledReason && (
            <div className={styles.warnNotice} data-proactive-watch-autodisabled="true">
              {t('bots_watch_auto_disabled')}
            </div>
          )}
          <div className={styles.statusDesc}>{t('bots_watch_off_desc')}</div>
        </div>
      )}

      {/* State 2 & 3: ON (zero-config minimal card by default; optional "More settings" collapsed) */}
      {config.on && (
        <>
          <div className={styles.statusDesc} data-proactive-watch-status-line="true">
            {renderPrimaryStatusLine()}
          </div>

          {moreOpen && (
            <div className={styles.moreBody} data-proactive-watch-more="true" data-proactive-watch-state="more">
              {/* 1. Cadence */}
              <div className={styles.groupBox}>
                <div className={styles.settingRow}>
                  <span className={styles.settingKey}>
                    <span className={styles.settingLabel}>{t('bots_watch_summary_cadence')}</span>
                    <span className={styles.settingHint}>{cadenceTimeLabel}</span>
                  </span>
                  <div className={styles.cadenceSeg} role="radiogroup" aria-label={t('bots_watch_summary_cadence')}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={config.cadence === 'daily'}
                      data-proactive-watch-cadence="daily"
                      className={`${styles.cadenceSegBtn}${config.cadence === 'daily' ? ` ${styles.cadenceSegBtnActive}` : ''}`}
                      onClick={() => handleCadenceChange('daily')}
                    >
                      {t('bots_watch_cadence_daily_short')}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={config.cadence === 'twice-daily'}
                      data-proactive-watch-cadence="twice-daily"
                      className={`${styles.cadenceSegBtn}${config.cadence === 'twice-daily' ? ` ${styles.cadenceSegBtnActive}` : ''}`}
                      onClick={() => handleCadenceChange('twice-daily')}
                    >
                      {t('bots_watch_cadence_twice_short')}
                    </button>
                  </div>
                </div>
              </div>

              {/* 2. Read-only sources (privacy boundary: email & private connectors default OFF) */}
              <div className={styles.groupBox} data-proactive-watch-sources="true">
                <div className={styles.groupHeader}>{t('bots_watch_sources_heading')}</div>
                <div className={styles.settingRow}>
                  <span className={styles.settingLabel}>{t('bots_watch_source_public_web')}</span>
                  <WatchSwitch
                    size="sm"
                    checked={config.sources.publicWeb}
                    ariaLabel={t('bots_watch_source_public_web')}
                    dataAttrs={{ 'data-proactive-watch-source': 'publicWeb' }}
                    onToggle={next => onPatchConfig({ sources: { publicWeb: next } })}
                  />
                </div>
                <div className={styles.settingRow}>
                  <span className={styles.settingLabel}>{t('bots_watch_source_github')}</span>
                  <WatchSwitch
                    size="sm"
                    checked={config.sources.githubReadOnly}
                    ariaLabel={t('bots_watch_source_github')}
                    dataAttrs={{ 'data-proactive-watch-source': 'githubReadOnly' }}
                    onToggle={next => onPatchConfig({ sources: { githubReadOnly: next } })}
                  />
                </div>
                <div className={styles.settingRow}>
                  <span className={styles.settingKey}>
                    <span className={styles.settingLabel}>{t('bots_watch_source_email')}</span>
                    <span className={styles.settingHint}>{t('bots_watch_source_opt_in_hint')}</span>
                  </span>
                  <WatchSwitch
                    size="sm"
                    checked={config.sources.emailReadOnly}
                    ariaLabel={t('bots_watch_source_email')}
                    dataAttrs={{ 'data-proactive-watch-source': 'emailReadOnly' }}
                    onToggle={next => onPatchConfig({ sources: { emailReadOnly: next } })}
                  />
                </div>
                <div className={styles.privateGroup}>
                  <div className={styles.privateHeader}>
                    <span className={styles.privateTitle}>{t('bots_watch_source_private_heading')}</span>
                    <span className={styles.settingHint}>{t('bots_watch_source_private_hint')}</span>
                  </div>
                  {privateConnectors.length === 0 ? (
                    <div className={styles.privateEmpty}>{t('bots_watch_source_private_empty')}</div>
                  ) : (
                    privateConnectors.map(conn => {
                      const checked = config.sources.privateConnectors.includes(conn.id.toLowerCase())
                      return (
                        <div key={conn.id} className={styles.settingRow}>
                          <span className={styles.settingLabel}>{conn.title}</span>
                          <WatchSwitch
                            size="sm"
                            checked={checked}
                            ariaLabel={conn.title}
                            dataAttrs={{ 'data-proactive-watch-private-connector': conn.id }}
                            onToggle={next => handleTogglePrivateConnector(conn.id.toLowerCase(), next)}
                          />
                        </div>
                      )
                    })
                  )}
                </div>
              </div>

              {/* 3. Optional collapsed row: 30-day mutes & extra manual keywords */}
              <div className={styles.groupBox} data-proactive-watch-extras="true">
                <button
                  type="button"
                  className={styles.extrasTrigger}
                  data-proactive-watch-extras-toggle="true"
                  aria-expanded={extrasOpen}
                  onClick={() => setExtrasOpen(prev => !prev)}
                >
                  <span className={styles.extrasTriggerLabel}>{t('bots_watch_extras_heading')}</span>
                  <span className={styles.extrasTriggerRight}>
                    <span>{extrasSummary}</span>
                    <span className={`${styles.chevron}${extrasOpen ? ` ${styles.chevronRightOpen}` : ''}`}>
                      <Icon name="chevron-right" size={11} />
                    </span>
                  </span>
                </button>

                {extrasOpen && (
                  <div className={styles.extrasBody} data-proactive-watch-extras-body="true">
                    <div className={styles.extrasHint}>{t('bots_watch_extras_hint')}</div>

                    {activeMutes.length > 0 && (
                      <div className={styles.subSection}>
                        <span className={styles.subLabel}>{t('bots_watch_mutes_heading')}</span>
                        <div className={styles.muteRow}>
                          {activeMutes.map(entry => {
                            const muteKey = `${entry.kind}:${entry.value}`
                            const isUnmuting = unmuteActions.isPending(muteKey)
                            return (
                              <span key={muteKey} className={styles.mutePill}>
                                <span>{entry.label || entry.value}</span>
                                <button
                                  type="button"
                                  className={styles.muteRestoreBtn}
                                  aria-busy={isUnmuting || undefined}
                                  disabled={isUnmuting}
                                  onClick={() => {
                                    void unmuteActions.run(
                                      muteKey,
                                      () =>
                                        onMute({
                                          botId: bot.id,
                                          kind: entry.kind,
                                          value: entry.value,
                                          unmute: true,
                                        }),
                                      { onError: notifyBotActionErrorOnce },
                                    )
                                  }}
                                >
                                  {t('bots_watch_unmute')}
                                </button>
                              </span>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {customTopics.length > 0 && (
                      <div className={styles.customList}>
                        {customTopics.map(topic => (
                          <div key={topic.id} className={styles.customRow} data-proactive-watch-custom={topic.id}>
                            <span className={styles.customTitle}>{topic.title}</span>
                            <button
                              type="button"
                              className={styles.iconActionBtn}
                              aria-label={fmt(t('bots_watch_custom_remove_aria'), { title: topic.title })}
                              onClick={() => handleRemoveCustomKeyword(topic.id)}
                            >
                              <Icon name="close" size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className={styles.addInputWrap}>
                      <input
                        type="text"
                        className={styles.addInput}
                        value={customQuery}
                        placeholder={t('bots_watch_custom_add_placeholder')}
                        aria-label={t('bots_watch_custom_add_placeholder')}
                        onChange={e => setCustomQuery(e.currentTarget.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            handleAddCustomKeyword()
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={styles.addSubmitBtn}
                        aria-label={t('bots_watch_custom_add_aria')}
                        disabled={customQuery.trim().length === 0}
                        onClick={handleAddCustomKeyword}
                      >
                        <Icon name="plus" size={12} />
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {snapshot && (
                <div className={styles.metaText} data-proactive-watch-budget="true">
                  {fmt(t('bots_watch_daily_budget'), {
                    action: snapshot.dailyUsage.needsActionSent,
                    maxAction: snapshot.limits.maxNeedsActionPerDay,
                    good: snapshot.dailyUsage.goodNewsSent,
                    maxGood: snapshot.limits.maxGoodNewsPerDay,
                  })}
                </div>
              )}
            </div>
          )}

          <div className={styles.footerBar} data-proactive-watch-state={moreOpen ? 'more' : 'on'}>
            <div className={styles.footerLeft}>
              <button
                type="button"
                className={styles.subtleBtn}
                data-proactive-watch-action={running ? 'stop' : 'run'}
                aria-busy={stopBusy || undefined}
                disabled={stopBusy || (!running && !active)}
                onClick={() => {
                  void handleRunOrStop()
                }}
              >
                <AsyncButtonContent busy={stopBusy} busyLabel={t('bots_watch_stopping')}>
                  {running ? t('bots_watch_stop') : t('bots_watch_run_now')}
                </AsyncButtonContent>
              </button>
              {!running && snapshot?.nextAt && (
                <span className={styles.metaText}>
                  {fmt(t('bots_watch_next_slot'), { time: formatShortTime(snapshot.nextAt) })}
                </span>
              )}
            </div>

            <button
              type="button"
              className={styles.textBtn}
              data-proactive-watch-more-btn="true"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(prev => !prev)}
            >
              <span>{moreOpen ? t('bots_watch_collapse') : t('bots_watch_more_settings')}</span>
              <span className={`${styles.chevron}${moreOpen ? ` ${styles.chevronDownOpen}` : ''}`}>
                <Icon name="chevron-down" size={11} />
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  )
}
