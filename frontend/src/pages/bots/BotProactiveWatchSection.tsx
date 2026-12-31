import { useEffect, useMemo, useState } from 'react'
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
  type BotProactiveWatchSources,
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

/**
 * Returns at most one short, non-redundant scope hint for a topic row.
 * Never repeats a repository slug that already appears verbatim in the title.
 */
export function buildTopicScopeHint(topic: BotProactiveWatchTopic): string | null {
  const lowerTitle = topic.title.toLowerCase()
  const parts: string[] = []
  const seen = new Set<string>()
  const push = (val: string) => {
    const clean = val.trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key) || lowerTitle.includes(key)) return
    seen.add(key)
    parts.push(clean)
  }
  for (const domain of topic.fingerprints.domains) {
    push(domain)
    if (parts.length >= 2) break
  }
  if (parts.length < 2) {
    for (const repo of topic.fingerprints.repos) {
      push(repo)
      if (parts.length >= 2) break
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function formatSourcesSummary(
  sources: BotProactiveWatchSources,
  t: (key: string) => string,
): string {
  const labels: string[] = []
  if (sources.publicWeb) labels.push(t('bots_watch_source_web_short'))
  if (sources.githubReadOnly) labels.push(t('bots_watch_source_github_short'))
  if (sources.emailReadOnly) labels.push(t('bots_watch_source_email_short'))
  if (sources.privateConnectors.length > 0) {
    labels.push(fmt(t('bots_watch_source_private_short'), { count: sources.privateConnectors.length }))
  }
  return labels.length > 0 ? labels.join(' · ') : t('bots_watch_source_none')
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
  onSuggestTopics?: (botId: string) => Promise<{ topics: BotProactiveWatchTopic[] }>
  onRunNow?: (botId: string) => Promise<unknown>
  onStopRun?: (botId: string) => Promise<unknown>
  onMute?: (args: { botId: string; kind: 'topic' | 'domain'; value: string; label?: string; unmute?: boolean }) => Promise<unknown>
  /** Optional initial disclosure overrides (used by tests & visual verification harnesses). */
  initialManageOpen?: boolean
  initialSourcesOpen?: boolean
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
  initialManageOpen = false,
  initialSourcesOpen = false,
}: BotProactiveWatchSectionProps) {
  const t = useT()
  const config = normalizeBotProactiveWatch(bot.proactiveWatch ?? DEFAULT_BOT_PROACTIVE_WATCH)
  const [draftTopics, setDraftTopics] = useState<BotProactiveWatchTopic[]>(config.topics)
  const [suggesting, setSuggesting] = useState(false)
  const [runBusy, setRunBusy] = useState(false)
  const [customQuery, setCustomQuery] = useState('')
  const [confirmPreviewOpen, setConfirmPreviewOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(initialManageOpen)
  const [sourcesOpen, setSourcesOpen] = useState(initialSourcesOpen)

  useEffect(() => {
    setDraftTopics(normalizeBotProactiveWatch(bot.proactiveWatch).topics)
  }, [bot.id, bot.proactiveWatch])

  useEffect(() => {
    setConfirmPreviewOpen(false)
    setManageOpen(initialManageOpen)
    setSourcesOpen(initialSourcesOpen)
  }, [bot.id, initialManageOpen, initialSourcesOpen])

  const active = isBotProactiveWatchActive(config)
  const running = Boolean(snapshot?.running) || runBusy
  const enabledDraftCount = draftTopics.filter(item => item.enabled).length
  const needsConfirm = (config.on && config.confirmedAt === null) || (!config.on && confirmPreviewOpen)
  const headerSwitchOn = config.on || confirmPreviewOpen

  const privateConnectors = useMemo(
    () => connectors.filter(c => c.enabledForBot && isProactiveWatchPrivateConnector(c.id)),
    [connectors],
  )

  const mutedTopicIds = useMemo(() => {
    const set = new Set<string>()
    for (const entry of snapshot?.activeMutes ?? []) {
      if (entry.kind === 'topic') set.add(entry.value)
    }
    return set
  }, [snapshot?.activeMutes])

  const standaloneMutes = useMemo(() => {
    const topicIds = new Set(draftTopics.map(item => item.id))
    return (snapshot?.activeMutes ?? []).filter(
      entry => entry.kind !== 'topic' || !topicIds.has(entry.value),
    )
  }, [snapshot?.activeMutes, draftTopics])

  const enterConfirmationPreview = async () => {
    setConfirmPreviewOpen(true)
    if (draftTopics.length > 0) {
      onPatchConfig({
        on: true,
        confirmedAt: null,
        topics: draftTopics,
      })
      return
    }
    setSuggesting(true)
    try {
      const res = await onSuggestTopics(bot.id)
      const extracted = Array.isArray(res?.topics)
        ? normalizeBotProactiveWatch({ topics: res.topics }).topics
        : []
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
  }

  const handleHeaderToggle = async (nextOn: boolean) => {
    if (!nextOn) {
      setConfirmPreviewOpen(false)
      setManageOpen(false)
      setSourcesOpen(false)
      onPatchConfig({ on: false })
      return
    }
    if (config.confirmedAt !== null && enabledDraftCount > 0) {
      setConfirmPreviewOpen(false)
      onPatchConfig({
        on: true,
        confirmedAt: config.confirmedAt,
        topics: draftTopics,
      })
      return
    }
    await enterConfirmationPreview()
  }

  const handleSuggestTopics = async () => {
    if (suggesting) return
    setSuggesting(true)
    try {
      const res = await onSuggestTopics(bot.id)
      const extracted = Array.isArray(res?.topics)
        ? normalizeBotProactiveWatch({ topics: res.topics }).topics
        : []
      setDraftTopics(extracted)
      onPatchConfig({ topics: extracted })
    } finally {
      setSuggesting(false)
    }
  }

  const handleConfirmEnable = () => {
    if (enabledDraftCount === 0) return
    setConfirmPreviewOpen(false)
    setManageOpen(false)
    onPatchConfig({
      on: true,
      confirmedAt: Date.now(),
      topics: draftTopics,
    })
  }

  const handleCancelConfirm = () => {
    setConfirmPreviewOpen(false)
    if (config.on && config.confirmedAt === null) {
      onPatchConfig({ on: false })
    }
  }

  const handleToggleTopic = (topicId: string, nextEnabled: boolean) => {
    const next = draftTopics.map(item =>
      item.id === topicId ? { ...item, enabled: nextEnabled } : item,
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

  const cadenceTimeLabel = config.cadence === 'twice-daily'
    ? t('bots_watch_cadence_twice_time')
    : t('bots_watch_cadence_daily_time')

  const topicsCountLabel = enabledDraftCount === draftTopics.length
    ? fmt(t('bots_watch_topics_count'), { count: enabledDraftCount })
    : fmt(t('bots_watch_topics_count_partial'), { enabled: enabledDraftCount, total: draftTopics.length })

  const sourcesSummary = formatSourcesSummary(config.sources, t)

  const renderCadenceSegmented = () => (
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
  )

  const renderTopicEditor = (allowMute: boolean) => (
    <div className={styles.subSection}>
      {allowMute && (
        <div className={styles.subHeader}>
          <span className={styles.subTitle}>{t('bots_watch_topics_heading')}</span>
          <button
            type="button"
            className={styles.textBtn}
            data-proactive-watch-suggest-btn="true"
            disabled={suggesting}
            onClick={() => {
              void handleSuggestTopics()
            }}
          >
            <Icon name="refresh" size={11} />
            <span>{suggesting ? t('bots_watch_suggesting') : t('bots_watch_suggest_btn')}</span>
          </button>
        </div>
      )}

      <div className={styles.topicList}>
        {draftTopics.length === 0 ? (
          <div className={styles.emptyText}>
            {suggesting ? t('bots_watch_suggesting') : t('bots_watch_topics_empty')}
          </div>
        ) : (
          draftTopics.map(topic => {
            const hint = buildTopicScopeHint(topic)
            const isMuted = mutedTopicIds.has(topic.id)
            return (
              <div key={topic.id} className={styles.topicRow} data-proactive-watch-topic={topic.id}>
                <div className={styles.topicSwitchWrap}>
                  <WatchSwitch
                    size="sm"
                    checked={topic.enabled}
                    ariaLabel={fmt(t('bots_watch_topic_toggle_aria'), { title: topic.title })}
                    onToggle={nextEnabled => handleToggleTopic(topic.id, nextEnabled)}
                  />
                </div>
                <div className={styles.topicContent}>
                  <span className={`${styles.topicTitle}${topic.enabled ? '' : ` ${styles.topicTitleMuted}`}`}>
                    {topic.title}
                  </span>
                  {(hint || isMuted) && (
                    <div className={styles.topicMetaRow}>
                      {hint && <span className={styles.topicHint}>{hint}</span>}
                      {isMuted && (
                        <button
                          type="button"
                          className={styles.mutedTagBtn}
                          aria-label={fmt(t('bots_watch_topic_unmute_aria'), { title: topic.title })}
                          onClick={() => {
                            void onMute({
                              botId: bot.id,
                              kind: 'topic',
                              value: topic.id,
                              unmute: true,
                            })
                          }}
                        >
                          <span>{t('bots_watch_topic_muted_tag')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className={styles.topicActions}>
                  {allowMute && !isMuted && (
                    <button
                      type="button"
                      className={styles.iconActionBtn}
                      data-proactive-watch-mute-topic={topic.id}
                      aria-label={fmt(t('bots_watch_topic_mute_aria'), { title: topic.title })}
                      onClick={() => {
                        void onMute({ botId: bot.id, kind: 'topic', value: topic.id, label: topic.title })
                      }}
                    >
                      <Icon name="bell-slash" size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.iconActionBtn}
                    aria-label={fmt(t('bots_watch_topic_remove_aria'), { title: topic.title })}
                    onClick={() => handleRemoveTopic(topic.id)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>

      <div className={styles.addInputWrap}>
        <input
          type="text"
          className={styles.addInput}
          value={customQuery}
          placeholder={t('bots_watch_topic_add_placeholder')}
          aria-label={t('bots_watch_topic_add_placeholder')}
          onChange={e => setCustomQuery(e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              handleAddCustomTopic()
            }
          }}
        />
        <button
          type="button"
          className={styles.addSubmitBtn}
          aria-label={t('bots_watch_topic_add_aria')}
          disabled={customQuery.trim().length === 0}
          onClick={handleAddCustomTopic}
        >
          <Icon name="plus" size={13} />
        </button>
      </div>
    </div>
  )

  const renderStatusText = () => {
    if (running) {
      return <span className={styles.metaText}>{t('bots_watch_running')}</span>
    }
    if (snapshot?.lastRunAt) {
      const outcome = outcomeLabel()
      return (
        <span className={styles.metaText}>
          {fmt(t('bots_watch_last_run'), { time: formatShortTime(snapshot.lastRunAt) })}
          {outcome ? ` · ${outcome}` : ''}
        </span>
      )
    }
    if (snapshot?.nextAt) {
      return (
        <span className={styles.metaText}>
          {fmt(t('bots_watch_next_slot'), { time: formatShortTime(snapshot.nextAt) })}
        </span>
      )
    }
    return null
  }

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
                title: t('bots_watch_info_schedule_title'),
                body: t('bots_watch_info_schedule_body'),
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
          checked={headerSwitchOn}
          ariaLabel={t('bots_watch_title')}
          dataAttrs={{ 'data-proactive-watch-toggle': 'true' }}
          onToggle={nextOn => {
            void handleHeaderToggle(nextOn)
          }}
        />
      </div>

      {/* State 1: Disabled */}
      {!headerSwitchOn && (
        <div className={styles.offBody} data-proactive-watch-state="off">
          {snapshot?.autoDisabledReason && (
            <div className={styles.warnNotice} data-proactive-watch-autodisabled="true">
              {t('bots_watch_auto_disabled')}
            </div>
          )}
          <div className={styles.offDesc}>{t('bots_watch_off_desc')}</div>
          <div className={styles.offActions}>
            <button
              type="button"
              className={styles.subtleBtn}
              data-proactive-watch-preview-btn="true"
              disabled={suggesting}
              onClick={() => {
                void enterConfirmationPreview()
              }}
            >
              {suggesting ? t('bots_watch_suggesting') : t('bots_watch_preview_enable')}
            </button>
          </div>
        </div>
      )}

      {/* State 1b: Inline confirmation preview (required before scheduled scans activate) */}
      {needsConfirm && (
        <div className={styles.confirmBox} data-proactive-watch-confirm-banner="true" data-proactive-watch-state="confirm">
          <div className={styles.confirmHeader}>
            <span className={styles.confirmPrompt}>{t('bots_watch_confirm_prompt')}</span>
            <button
              type="button"
              className={styles.textBtn}
              data-proactive-watch-suggest-btn="true"
              disabled={suggesting}
              onClick={() => {
                void handleSuggestTopics()
              }}
            >
              <Icon name="refresh" size={11} />
              <span>{suggesting ? t('bots_watch_suggesting') : t('bots_watch_suggest_btn')}</span>
            </button>
          </div>

          {renderTopicEditor(false)}

          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              data-proactive-watch-confirm-btn="true"
              disabled={enabledDraftCount === 0}
              onClick={handleConfirmEnable}
            >
              {t('bots_watch_confirm_btn')}
            </button>
            <button
              type="button"
              className={styles.subtleBtn}
              data-proactive-watch-cancel-btn="true"
              onClick={handleCancelConfirm}
            >
              {t('bots_watch_cancel_btn')}
            </button>
          </div>
        </div>
      )}

      {/* State 2: Active & collapsed compact summary */}
      {config.on && !needsConfirm && !manageOpen && (
        <>
          <div className={styles.summaryList} data-proactive-watch-summary="true" data-proactive-watch-state="summary">
            <div className={styles.summaryRow}>
              <span className={styles.summaryKey}>
                <span className={styles.summaryLabel}>{t('bots_watch_summary_cadence')}</span>
                <span className={styles.summaryTimeHint}>{cadenceTimeLabel}</span>
              </span>
              {renderCadenceSegmented()}
            </div>

            <button
              type="button"
              className={styles.summaryRowBtn}
              onClick={() => {
                setManageOpen(true)
                setSourcesOpen(false)
              }}
            >
              <span className={styles.summaryLabel}>{t('bots_watch_summary_topics')}</span>
              <span className={styles.summaryVal}>
                <span className={styles.summaryValText}>{topicsCountLabel}</span>
                <span className={styles.summaryChevron}>
                  <Icon name="chevron-right" size={12} />
                </span>
              </span>
            </button>

            <button
              type="button"
              className={styles.summaryRowBtn}
              onClick={() => {
                setManageOpen(true)
                setSourcesOpen(true)
              }}
            >
              <span className={styles.summaryLabel}>{t('bots_watch_summary_sources')}</span>
              <span className={styles.summaryVal}>
                <span className={styles.summaryValText}>{sourcesSummary}</span>
                <span className={styles.summaryChevron}>
                  <Icon name="chevron-right" size={12} />
                </span>
              </span>
            </button>
          </div>

          <div className={styles.footerBar}>
            <div className={styles.footerLeft}>
              <button
                type="button"
                className={styles.subtleBtn}
                data-proactive-watch-action={running ? 'stop' : 'run'}
                disabled={!running && !active}
                onClick={() => {
                  void handleRunOrStop()
                }}
              >
                {running ? t('bots_watch_stop') : t('bots_watch_run_now')}
              </button>
              {renderStatusText()}
            </div>

            <button
              type="button"
              className={styles.textBtn}
              data-proactive-watch-manage-btn="true"
              aria-expanded={false}
              onClick={() => setManageOpen(true)}
            >
              <span>{t('bots_watch_manage')}</span>
              <span className={styles.chevron}>
                <Icon name="chevron-down" size={11} />
              </span>
            </button>
          </div>
        </>
      )}

      {/* State 3 & 4: Active & expanded management */}
      {config.on && !needsConfirm && manageOpen && (
        <div className={styles.manageBody} data-proactive-watch-manage="true" data-proactive-watch-state="manage">
          <div className={styles.summaryList}>
            <div className={styles.summaryRow}>
              <span className={styles.summaryKey}>
                <span className={styles.summaryLabel}>{t('bots_watch_summary_cadence')}</span>
                <span className={styles.summaryTimeHint}>{cadenceTimeLabel}</span>
              </span>
              {renderCadenceSegmented()}
            </div>
          </div>

          {renderTopicEditor(true)}

          <div className={styles.sourcesBox} data-proactive-watch-sources="true">
            <button
              type="button"
              className={styles.sourcesTrigger}
              data-proactive-watch-sources-toggle="true"
              aria-expanded={sourcesOpen}
              onClick={() => setSourcesOpen(prev => !prev)}
            >
              <span className={styles.sourcesTriggerLabel}>{t('bots_watch_sources_heading')}</span>
              <span className={styles.sourcesTriggerRight}>
                <span className={styles.summaryValText}>{sourcesSummary}</span>
                <span className={`${styles.chevron}${sourcesOpen ? ` ${styles.chevronOpen}` : ''}`}>
                  <Icon name="chevron-right" size={12} />
                </span>
              </span>
            </button>

            {sourcesOpen && (
              <div className={styles.sourcesBody} data-proactive-watch-sources-body="true">
                <div className={styles.sourceRow}>
                  <span className={styles.sourceLabel}>{t('bots_watch_source_public_web')}</span>
                  <WatchSwitch
                    size="sm"
                    checked={config.sources.publicWeb}
                    ariaLabel={t('bots_watch_source_public_web')}
                    dataAttrs={{ 'data-proactive-watch-source': 'publicWeb' }}
                    onToggle={next => onPatchConfig({ sources: { publicWeb: next } })}
                  />
                </div>

                <div className={styles.sourceRow}>
                  <span className={styles.sourceLabel}>{t('bots_watch_source_github')}</span>
                  <WatchSwitch
                    size="sm"
                    checked={config.sources.githubReadOnly}
                    ariaLabel={t('bots_watch_source_github')}
                    dataAttrs={{ 'data-proactive-watch-source': 'githubReadOnly' }}
                    onToggle={next => onPatchConfig({ sources: { githubReadOnly: next } })}
                  />
                </div>

                <div className={styles.sourceRow}>
                  <span className={styles.sourceLabelGroup}>
                    <span className={styles.sourceLabel}>{t('bots_watch_source_email')}</span>
                    <span className={styles.sourceHint}>{t('bots_watch_source_opt_in_hint')}</span>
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
                    <span className={styles.sourceHint}>{t('bots_watch_source_private_hint')}</span>
                  </div>
                  {privateConnectors.length === 0 ? (
                    <div className={styles.privateEmpty}>{t('bots_watch_source_private_empty')}</div>
                  ) : (
                    privateConnectors.map(conn => {
                      const checked = config.sources.privateConnectors.includes(conn.id.toLowerCase())
                      return (
                        <div key={conn.id} className={styles.sourceRow}>
                          <span className={styles.sourceLabel}>{conn.title}</span>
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
            )}
          </div>

          {standaloneMutes.length > 0 && (
            <div className={styles.subSection}>
              <span className={styles.subTitle}>{t('bots_watch_mutes_heading')}</span>
              <div className={styles.muteRow}>
                {standaloneMutes.map(entry => (
                  <span key={`${entry.kind}:${entry.value}`} className={styles.mutePill}>
                    <span>{entry.label || entry.value}</span>
                    <button
                      type="button"
                      className={styles.muteRestoreBtn}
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

          <div className={styles.footerBar}>
            <div className={styles.footerLeft}>
              <button
                type="button"
                className={styles.subtleBtn}
                data-proactive-watch-action={running ? 'stop' : 'run'}
                disabled={!running && !active}
                onClick={() => {
                  void handleRunOrStop()
                }}
              >
                {running ? t('bots_watch_stop') : t('bots_watch_run_now')}
              </button>
              {renderStatusText()}
            </div>

            <button
              type="button"
              className={styles.textBtn}
              data-proactive-watch-manage-btn="true"
              aria-expanded={true}
              onClick={() => setManageOpen(false)}
            >
              <span>{t('bots_watch_collapse')}</span>
              <span className={`${styles.chevron} ${styles.chevronDownOpen}`}>
                <Icon name="chevron-down" size={11} />
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
