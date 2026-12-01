import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DropdownSelect } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { listPendingPromptsForSessions, subscribeSessionApprovalPrompts, type SessionPendingPromptItem } from '../../chat/approval-prompts-bridge'
import { renderMarkdownHtml } from '../../chat/markdown'
import { useT } from '../../i18n'
import {
  BOT_GROUP_MEMBER_MIN,
  detectActiveBotGroupMentionQuery,
  formatDefaultBotGroupName,
  isStreamingPassPrefix,
  previewBotGroupDraftAudience,
  type BotGlyph,
  type BotGroupMessage,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotGroupTurnActivity,
  type BotGroupTurnRecord,
  type BotTone,
} from '../../../../shared/bots'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import { FieldInfoButton } from './FieldInfoButton'
import {
  createBotGroupAndOpen,
  findBotById,
  getBotGroupDraft,
  jumpFromBotToSession,
  loadBotGroupRoom,
  openBotCreateView,
  openBotGroupSettingsInPanel,
  returnFromBotsCreateOverlay,
  retryBotGroupTurn,
  sendBotGroupMessage,
  setBotGroupDraft,
  stopBotGroupExecution,
  updateBotGroupProfile,
  updateBotProfile,
  useBotsState,
  type BotGroupAttachmentDraft,
} from './store'
import styles from './bots.module.css'

function currentLocaleKind(): 'zh' | 'en' {
  return (window as any).currentLang === 'en' ? 'en' : 'zh'
}

const DIRECTIVE_STRIP_RE = /^[ \t]*::created-thread\{[^}\n]*\bthreadId="[^"]+"[^}\n]*\}[ \t]*$/gm
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp)$/i

function stripThreadDirectives(raw: string): string {
  return (raw || '').replace(DIRECTIVE_STRIP_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

function basenameOfPath(filePath: string): string {
  const parts = (filePath || '').split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || filePath
}

function resolveAttachmentMediaUrl(filePath: string, sessionId?: string): string {
  const mediaApi = (window as any)?.klaus?.media
  if (typeof mediaApi?.url === 'function') {
    return mediaApi.url(filePath, sessionId)
  }
  return ''
}

export function BotGroupCreateView() {
  const t = useT()
  const snap = useBotsState()
  const isZh = currentLocaleKind() === 'zh'

  const [selectedBotIds, setSelectedBotIds] = useState<string[]>(() =>
    snap.bots.slice(0, Math.min(3, snap.bots.length)).map(b => b.id),
  )
  const [name, setName] = useState('')
  const [replyModeKind, setReplyModeKind] = useState<'all' | 'mentions' | 'bot'>('bot')
  const [leadBotId, setLeadBotId] = useState<string>(() => snap.bots[0]?.id ?? '')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (selectedBotIds.length === 0 && snap.bots.length >= 2) {
      setSelectedBotIds(snap.bots.slice(0, Math.min(3, snap.bots.length)).map(b => b.id))
    }
    if (!selectedBotIds.includes(leadBotId) && selectedBotIds[0]) {
      setLeadBotId(selectedBotIds[0])
    }
  }, [snap.bots.length, selectedBotIds, leadBotId])

  const selectedBots = useMemo(
    () => selectedBotIds.map(id => snap.bots.find(b => b.id === id)).filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [selectedBotIds, snap.bots],
  )

  const defaultNamePreview = useMemo(
    () => formatDefaultBotGroupName(selectedBots.map(b => b.name), isZh),
    [selectedBots, isZh],
  )

  const toggleMember = (botId: string) => {
    setSelectedBotIds(prev => (
      prev.includes(botId) ? prev.filter(id => id !== botId) : [...prev, botId]
    ))
  }

  const effectiveLeadBot = useMemo(
    () => selectedBots.find(b => b.id === leadBotId) ?? selectedBots[0] ?? null,
    [selectedBots, leadBotId],
  )
  const effectiveReplyKind: 'all' | 'mentions' | 'bot' =
    replyModeKind === 'bot' && !effectiveLeadBot ? 'all' : replyModeKind

  const handleSubmit = async () => {
    if (submitting || selectedBotIds.length < BOT_GROUP_MEMBER_MIN) return
    setSubmitting(true)
    try {
      const effectiveLeadBotId = effectiveLeadBot?.id ?? ''
      const replyMode: BotGroupReplyMode = effectiveReplyKind === 'mentions'
        ? { kind: 'mentions' }
        : effectiveReplyKind === 'bot' && effectiveLeadBotId
          ? { kind: 'bot', botId: effectiveLeadBotId }
          : { kind: 'all' }
      await createBotGroupAndOpen({
        botIds: selectedBotIds,
        ...(name.trim() ? { name: name.trim() } : {}),
        replyMode,
      })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={`${styles.page} ${styles.pageNoSubheader}`}
      data-bot-group-create-page="true"
      onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault()
          void handleSubmit()
        }
      }}
    >
      <div className={styles.pageHead}>
        <div className={styles.pageTitleRow}>
          <h1 className={styles.pageTitle}>{t('bots_group_create_title')}</h1>
          <FieldInfoButton
            label={t('bots_group_create_title')}
            infoKey="create-group-intro"
            items={[t('bots_group_create_subtitle')]}
          />
        </div>
      </div>

      {snap.bots.length < BOT_GROUP_MEMBER_MIN ? (
        <>
          <p className={styles.groupNeedTwoNotice}>{t('bots_group_need_two_bots')}</p>
          <div className={styles.createFooterActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => returnFromBotsCreateOverlay()}
            >
              {t('bots_create_cancel')}
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => openBotCreateView('video')}
            >
              {t('bots_new')}
            </button>
          </div>
        </>
      ) : (
        <>
          <section className={styles.configGroup}>
            <div className={styles.fieldHeadBetween}>
              <div className={styles.labelWithInfo}>
                <span className={styles.label}>{t('bots_group_members_short')}</span>
                <FieldInfoButton
                  label={t('bots_group_members_short')}
                  infoKey="create-group-members"
                  items={[t('bots_group_members_info')]}
                />
              </div>
              <span className={styles.panelMetaTime}>
                {t('bots_group_members_selected').replace('{count}', String(selectedBotIds.length))}
              </span>
            </div>

            <div className={styles.groupCreateMemberGrid}>
              {snap.bots.map(bot => {
                const checked = selectedBotIds.includes(bot.id)
                return (
                  <button
                    key={bot.id}
                    type="button"
                    aria-pressed={checked}
                    data-group-member-option={bot.id}
                    className={`${styles.groupMemberOptionCompact}${checked ? ` ${styles.groupMemberOptionActive}` : ''}`}
                    onClick={() => toggleMember(bot.id)}
                  >
                    <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={22} />
                    <span className={styles.groupMemberOptionText}>
                      <span className={styles.groupMemberOptionName}>{bot.name}</span>
                    </span>
                    <span className={`${styles.groupCheckDot}${checked ? ` ${styles.groupCheckDotOn}` : ''}`} aria-hidden="true">
                      {checked ? '✓' : ''}
                    </span>
                  </button>
                )
              })}
            </div>

            {selectedBotIds.length < BOT_GROUP_MEMBER_MIN ? (
              <div className={styles.groupMinWarnLine} data-group-min-warn="true">
                {t('bots_group_select_min_hint')}
              </div>
            ) : null}
          </section>

          <section className={styles.configGroup}>
            <div className={styles.labelWithInfo}>
              <label className={styles.label} htmlFor="bots-create-group-name">
                {t('bots_group_name_short')}
              </label>
              <FieldInfoButton
                label={t('bots_group_name_short')}
                infoKey="create-group-name"
                items={[t('bots_group_name_info')]}
              />
            </div>

            <div className={styles.identityHeroRow}>
              <span className={styles.identityAvatarStatic} aria-hidden="true">
                <BotGroupAvatar members={selectedBots} size={26} />
              </span>
              <input
                id="bots-create-group-name"
                type="text"
                className={styles.input}
                value={name}
                placeholder={defaultNamePreview || t('bots_group_name_placeholder')}
                onChange={e => setName(e.target.value)}
              />
            </div>
          </section>

          <section className={styles.configGroup}>
            <div className={styles.labelWithInfo}>
              <span className={styles.label}>{t('bots_group_reply_mode_label')}</span>
              <FieldInfoButton
                label={t('bots_group_reply_mode_label')}
                infoKey="create-group-reply-mode"
                items={[
                  {
                    title: t('bots_group_reply_option_lead'),
                    body: t('bots_group_reply_lead_desc').replace('{name}', effectiveLeadBot?.name ?? 'Bot'),
                  },
                  {
                    title: t('bots_group_reply_all'),
                    body: t('bots_group_reply_all_desc'),
                  },
                  {
                    title: t('bots_group_reply_mentions'),
                    body: t('bots_group_reply_mentions_desc'),
                  },
                ]}
              />
            </div>

            <div className={styles.groupCreateReplyRow} data-active-reply-mode={effectiveReplyKind}>
              <div className={styles.groupCreateReplyMain}>
                <DropdownSelect
                  triggerId="bots-create-group-reply-mode"
                  ariaLabel={t('bots_group_reply_mode_label')}
                  block
                  value={effectiveReplyKind}
                  items={[
                    ...(selectedBots.length > 0
                      ? [{ value: 'bot', label: t('bots_group_reply_option_lead') }]
                      : []),
                    { value: 'all', label: t('bots_group_reply_all') },
                    { value: 'mentions', label: t('bots_group_reply_mentions') },
                  ]}
                  onChange={val => setReplyModeKind(val as 'all' | 'mentions' | 'bot')}
                />
              </div>

              {effectiveReplyKind === 'bot' && effectiveLeadBot ? (
                <div className={styles.groupCreateReplyLead}>
                  <DropdownSelect
                    triggerId="bots-create-group-lead-bot"
                    ariaLabel={t('bots_group_reply_lead_picker')}
                    block
                    value={effectiveLeadBot.id}
                    items={selectedBots.map(b => ({
                      value: b.id,
                      label: b.name,
                      leading: <BotAvatar tone={b.tone} glyph={b.glyph} avatarUrl={b.avatarDataUrl} size={15} />,
                    }))}
                    onChange={val => {
                      setLeadBotId(val)
                      setReplyModeKind('bot')
                    }}
                  />
                </div>
              ) : null}
            </div>
          </section>

          <div className={styles.createFooterActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => returnFromBotsCreateOverlay()}
            >
              {t('bots_create_cancel')}
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={submitting || selectedBotIds.length < BOT_GROUP_MEMBER_MIN}
              onClick={() => void handleSubmit()}
            >
              {t('bots_group_create_submit')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function GroupDispatchedThreadCard({ threadId, botId }: { threadId: string; botId: string }) {
  const t = useT()
  const snap = useBotsState()
  const item = snap.dispatchedSessions.find(row => row.id === threadId)
  const known = (typeof window !== 'undefined' ? (window as any).getKnownSessionInfo?.(threadId) : null) || null
  const title = item?.title || (typeof known?.title === 'string' && known.title.trim() ? known.title.trim() : '') || t('bots_card_enter_session')
  const projectLabel = item?.projectName || t('bots_card_regular_chat')
  const waiting = Boolean(item?.waiting)
  const working = Boolean(item?.working ?? known?.isWorking)
  const statusLabel = waiting
    ? t('bots_card_status_waiting')
    : working
      ? t('bots_card_status_working')
      : t('bots_card_status_done')
  const statusCls = waiting
    ? styles.statusWaiting
    : working
      ? styles.statusWorking
      : styles.statusDone

  return (
    <div className={styles.inlineTaskCard} data-bot-dispatched-thread-id={threadId}>
      <div className={styles.taskMain}>
        <div className={styles.taskTitleLine}>
          <span className={styles.taskTitle}>{title}</span>
          <span className={`${styles.statusBadge} ${statusCls}`}>{statusLabel}</span>
        </div>
        <div className={styles.taskSubline}>
          <span>{projectLabel}</span>
          {item?.gitBranch && <span>· {item.gitBranch}</span>}
        </div>
      </div>
      <div className={styles.taskActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          data-created-thread-id={threadId}
          onClick={() => jumpFromBotToSession(threadId, botId)}
        >
          {working && !waiting ? t('bots_card_view_progress') : t('bots_card_enter_session')}
        </button>
      </div>
    </div>
  )
}

function GroupTurnActivityTrail({
  activities,
  isStreaming,
}: {
  activities?: BotGroupTurnActivity[]
  isStreaming: boolean
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  if (!activities || activities.length === 0) return null

  const runningItem = [...activities].reverse().find(a => a.status === 'running')
  const latestItem = activities[activities.length - 1]
  const summaryLabel = isStreaming && runningItem
    ? runningItem.label
    : t('bots_group_activities_summary').replace('{count}', String(activities.length))

  return (
    <div className={styles.groupTurnActivities} data-group-turn-activities={activities.length}>
      <button
        type="button"
        className={styles.groupTurnActivityToggle}
        aria-expanded={expanded ? 'true' : 'false'}
        onClick={() => setExpanded(v => !v)}
      >
        {isStreaming && runningItem ? (
          <span className={styles.miniSpinRing} aria-hidden="true" />
        ) : (
          <span
            className={latestItem?.status === 'error' ? styles.groupTurnActivityDotErr : styles.groupTurnActivityDotDone}
            aria-hidden="true"
          />
        )}
        <span>{summaryLabel}</span>
      </button>
      {expanded && (
        <div className={styles.groupTurnActivityList}>
          {activities.map(act => (
            <div key={act.id} className={styles.groupTurnActivityItem} data-group-turn-activity-item={act.id}>
              {act.status === 'running' ? (
                <span className={styles.miniSpinRing} aria-hidden="true" />
              ) : (
                <span
                  className={act.status === 'error' ? styles.groupTurnActivityDotErr : styles.groupTurnActivityDotDone}
                  aria-hidden="true"
                />
              )}
              <span>{act.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function enhanceGroupMarkdownHtml(html: string, copyLabel: string): string {
  if (!html || !html.includes('<pre')) return html
  if (typeof document !== 'undefined') {
    const host = document.createElement('div')
    host.innerHTML = html
    host.querySelectorAll('pre code').forEach(block => {
      const pre = block.parentElement
      if (!pre || pre.parentElement?.classList.contains(styles.groupCodeBlock)) return
      const langClass = [...block.classList].find(c => c.startsWith('language-'))
      const lang = langClass ? langClass.replace('language-', '') : ''
      const wrapper = document.createElement('div')
      wrapper.className = styles.groupCodeBlock
      pre.replaceWith(wrapper)
      wrapper.appendChild(pre)
      if (lang && lang !== 'plaintext') {
        const badge = document.createElement('span')
        badge.className = styles.groupCodeLang
        badge.textContent = lang
        wrapper.appendChild(badge)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'code-copy'
      btn.setAttribute('data-code-copy-btn', 'true')
      btn.textContent = copyLabel
      wrapper.appendChild(btn)
    })
    return host.innerHTML
  }
  return html.replace(
    /<pre><code(?:\s+class="([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g,
    (_full, rawCls: string | undefined, inner: string) => {
      const langMatch = (rawCls || '').match(/(?:^|\s)language-([^\s"]+)/)
      const lang = langMatch?.[1] && langMatch[1] !== 'plaintext' ? langMatch[1] : ''
      const badgeHtml = lang ? `<span class="${styles.groupCodeLang}">${lang}</span>` : ''
      const clsAttr = rawCls ? ` class="${rawCls}"` : ''
      return `<div class="${styles.groupCodeBlock}"><pre><code${clsAttr}>${inner}</code></pre>${badgeHtml}<button type="button" class="code-copy" data-code-copy-btn="true">${copyLabel}</button></div>`
    },
  )
}

function handleMarkdownBodyClick(e: React.MouseEvent<HTMLDivElement>): void {
  const target = e.target as HTMLElement | null
  if (!target) return

  const copyBtn = target.closest<HTMLButtonElement>('.code-copy, [data-code-copy-btn="true"], [data-copy-code], .code-copy-btn')
  if (copyBtn) {
    const codeBlock = copyBtn.closest(`.${styles.groupCodeBlock}`)?.querySelector('code')
      ?? copyBtn.closest('pre')?.querySelector('code')
      ?? copyBtn.parentElement?.querySelector('code')
    const rawCode = codeBlock?.textContent ?? ''
    if (rawCode && navigator.clipboard?.writeText) {
      e.preventDefault()
      const prevLabel = copyBtn.textContent || 'Copy'
      void navigator.clipboard.writeText(rawCode).then(() => {
        copyBtn.textContent = currentLocaleKind() === 'zh' ? '已复制' : 'Copied'
        setTimeout(() => { copyBtn.textContent = prevLabel }, 1600)
      }).catch(() => {})
    }
    return
  }

  const img = target.closest<HTMLImageElement>('img')
  if (img && img.src) {
    e.preventDefault()
    ;(window as any).openImageLightbox?.(img.src)
    return
  }

  const anchor = target.closest<HTMLAnchorElement>('a[href]')
  if (anchor) {
    const href = anchor.getAttribute('href') || ''
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault()
      void (window as any).klaus?.app?.openExternal?.(href)
    }
  }
}

function GroupMemberTurnBubble({
  groupId,
  messageId,
  turn,
  onMentionBot,
}: {
  groupId: string
  messageId: string
  turn: BotGroupTurnRecord
  onMentionBot: (botName: string) => void
}) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const liveBot = findBotById(turn.botId)
  const cleanedText = useMemo(() => {
    if (turn.status === 'streaming' && isStreamingPassPrefix(turn.text)) return ''
    return stripThreadDirectives(turn.text)
  }, [turn.status, turn.text])
  const copyCodeLabel = t('bots_group_turn_copy')
  const html = useMemo(
    () => (cleanedText ? enhanceGroupMarkdownHtml(renderMarkdownHtml(cleanedText, turn.sessionId || `group-${groupId}`), copyCodeLabel) : ''),
    [cleanedText, turn.sessionId, groupId, copyCodeLabel],
  )

  if (turn.status === 'passed') return null

  const canRetry = turn.status === 'error' || turn.status === 'stopped' || (turn.status === 'paused' && !liveBot?.paused)
  const canResumeAndRetry = turn.status === 'paused' && Boolean(liveBot?.paused)
  const speakerName = liveBot?.name ?? turn.botName

  const handleCopy = () => {
    if (!cleanedText || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(cleanedText).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => {})
  }

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await retryBotGroupTurn(groupId, messageId, turn.botId)
    } finally {
      setRetrying(false)
    }
  }

  const handleResumeAndRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await updateBotProfile({ id: turn.botId, paused: false })
      await retryBotGroupTurn(groupId, messageId, turn.botId)
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div className={styles.groupTurnRow} data-group-turn-id={turn.turnId} data-group-bot-id={turn.botId}>
      <div className={styles.groupTurnAvatarCol}>
        <BotAvatar
          tone={liveBot?.tone ?? turn.botTone}
          glyph={liveBot?.glyph ?? turn.botGlyph}
          avatarUrl={liveBot?.avatarDataUrl ?? turn.botAvatarUrl}
          size={26}
        />
      </div>
      <div className={styles.groupTurnBodyCol}>
        <div className={styles.groupTurnHeader}>
          <span className={styles.groupTurnSpeaker}>{speakerName}</span>
          {turn.handoffFromBotName && (
            <span className={styles.groupTurnHandoffBadge}>
              {t('bots_group_turn_handoff').replace('{name}', turn.handoffFromBotName)}
            </span>
          )}
          {(turn.status === 'streaming' || turn.status === 'queued') && (
            <button
              type="button"
              className={styles.groupTurnStopMini}
              onClick={() => void stopBotGroupExecution(groupId, turn.botId)}
            >
              {t('bots_group_stop')}
            </button>
          )}
        </div>

        <GroupTurnActivityTrail
          activities={turn.activities}
          isStreaming={turn.status === 'streaming'}
        />

        {html ? (
          <div
            className={`md ${styles.groupTurnMarkdown}`}
            onClick={handleMarkdownBodyClick}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : turn.status === 'queued' ? (
          <div className={styles.groupTurnStateLine}>
            <span className={styles.groupPulseDot} aria-hidden="true" />
            <span>{t('bots_group_turn_queued')}</span>
          </div>
        ) : turn.status === 'streaming' ? (
          <div className={styles.groupTurnStateLine}>
            <span className={styles.groupPulseDot} aria-hidden="true" />
            <span>{t('bots_group_turn_thinking')}</span>
          </div>
        ) : null}

        {turn.status === 'stopped' && (
          <div className={styles.groupTurnMutedNote}>{t('bots_group_turn_stopped')}</div>
        )}
        {turn.status === 'paused' && (
          <div className={styles.groupTurnMutedNote}>{t('bots_group_turn_paused')}</div>
        )}
        {turn.status === 'error' && (
          <div className={styles.groupTurnErrorNote}>{turn.error || 'Error'}</div>
        )}

        {turn.createdThreadIds.length > 0 && (
          <div className={styles.groupTurnCardsStack}>
            {turn.createdThreadIds.map(tid => (
              <GroupDispatchedThreadCard key={tid} threadId={tid} botId={turn.botId} />
            ))}
          </div>
        )}

        {(turn.status === 'done' || canRetry || canResumeAndRetry) && (
          <div
            className={`${styles.groupTurnActionBar}${canRetry || canResumeAndRetry ? ` ${styles.groupTurnActionBarAlways}` : ''}`}
          >
            <button
              type="button"
              className={styles.groupTurnActionBtn}
              data-group-turn-mention={turn.botId}
              onClick={() => onMentionBot(speakerName)}
            >
              <span>@{t('bots_group_turn_reply_at')}</span>
            </button>
            {cleanedText && (
              <button
                type="button"
                className={styles.groupTurnActionBtn}
                onClick={handleCopy}
              >
                <span>{copied ? t('bots_group_turn_copied') : t('bots_group_turn_copy')}</span>
              </button>
            )}
            {canRetry && (
              <button
                type="button"
                className={styles.groupTurnActionBtn}
                disabled={retrying}
                data-group-turn-retry={turn.turnId}
                onClick={() => void handleRetry()}
              >
                <span>{t('bots_group_turn_retry')}</span>
              </button>
            )}
            {canResumeAndRetry && (
              <button
                type="button"
                className={styles.groupTurnActionBtn}
                disabled={retrying}
                onClick={() => void handleResumeAndRetry()}
              >
                <span>{t('bots_group_turn_resume_bot')}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

type LoadedApprovalCards = typeof import('../../chat/transcript/approval-cards')
let cachedApprovalCards: LoadedApprovalCards | null = null

function GroupApprovalDock({ group }: { group: BotGroupSummary }) {
  const t = useT()
  const memberSessionIds = useMemo(
    () => group.members.map(m => m.sessionId).filter(Boolean),
    [group.members],
  )
  const snapshotSignatureRef = useRef('')
  const snapshotCacheRef = useRef<SessionPendingPromptItem[]>([])

  const getPrompts = useCallback((): SessionPendingPromptItem[] => {
    const items = listPendingPromptsForSessions(memberSessionIds)
    const sig = items.map(i => `${i.kind}:${i.sessionId}:${i.req.requestId}`).join('|')
    if (sig === snapshotSignatureRef.current) {
      return snapshotCacheRef.current
    }
    snapshotSignatureRef.current = sig
    snapshotCacheRef.current = items
    return items
  }, [memberSessionIds])

  const prompts = useSyncExternalStore(subscribeSessionApprovalPrompts, getPrompts, getPrompts)
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null)
  const [cardsMod, setCardsMod] = useState<LoadedApprovalCards | null>(() => cachedApprovalCards)

  useEffect(() => {
    if (prompts.length === 0 || cardsMod) return
    let cancelled = false
    void import('../../chat/transcript/approval-cards').then(mod => {
      cachedApprovalCards = mod
      if (!cancelled) setCardsMod(mod)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [prompts.length, cardsMod])

  if (prompts.length === 0) return null

  const activeItem = prompts.find(p => p.req.requestId === selectedRequestId) ?? prompts[0]!
  const memberBySession = new Map(
    group.members.map(m => {
      const snap = group.memberSnapshots.find(ms => ms.botId === m.botId)
      const live = findBotById(m.botId)
      return [
        m.sessionId,
        {
          botId: m.botId,
          name: live?.name ?? snap?.name ?? m.botId,
          tone: live?.tone ?? snap?.tone ?? 'cobalt',
          glyph: live?.glyph ?? snap?.glyph ?? 'bot',
          avatarUrl: live?.avatarDataUrl ?? snap?.avatarDataUrl ?? null,
        },
      ] as const
    }),
  )
  const author = memberBySession.get(activeItem.sessionId)

  return (
    <div className={styles.groupApprovalDock} data-group-approval-dock={group.id}>
      <div className={styles.groupApprovalHeader}>
        {author && (
          <div className={styles.groupApprovalAuthor}>
            <BotAvatar tone={author.tone} glyph={author.glyph} avatarUrl={author.avatarUrl} size={18} />
            <span>{t('bots_group_approval_from').replace('{name}', author.name)}</span>
          </div>
        )}
        {prompts.length > 1 && (
          <div className={styles.groupApprovalTabs}>
            {prompts.map((item, idx) => {
              const itemAuthor = memberBySession.get(item.sessionId)
              const active = item.req.requestId === activeItem.req.requestId
              return (
                <button
                  key={item.req.requestId}
                  type="button"
                  className={`${styles.groupApprovalTab}${active ? ` ${styles.groupApprovalTabActive}` : ''}`}
                  onClick={() => setSelectedRequestId(item.req.requestId)}
                >
                  {itemAuthor ? `${itemAuthor.name} (${idx + 1})` : `#${idx + 1}`}
                </button>
              )
            })}
          </div>
        )}
      </div>

      <div key={activeItem.req.requestId}>
        {cardsMod ? (
          activeItem.kind === 'permission' ? (
            <cardsMod.PermissionCard
              req={activeItem.req}
              startedAt={activeItem.startedAt}
              resolved={null}
              sessionId={activeItem.sessionId}
            />
          ) : activeItem.kind === 'ask' ? (
            <cardsMod.AskUserQuestionCard
              req={activeItem.req}
              resolved={null}
              sessionId={activeItem.sessionId}
            />
          ) : (
            <cardsMod.ElicitCard
              req={activeItem.req}
              resolved={null}
              sessionId={activeItem.sessionId}
            />
          )
        ) : null}
      </div>
    </div>
  )
}

interface MentionOption {
  key: string
  insertToken: string
  label: string
  desc: string
  isEveryone?: boolean
  tone?: BotTone
  glyph?: BotGlyph
  avatarDataUrl?: string | null
}

function BotGroupRoomStageBody() {
  const t = useT()
  const snap = useBotsState()
  const group: BotGroupSummary | null = useMemo(
    () => (snap.activeGroupId ? snap.groups.find(g => g.id === snap.activeGroupId) ?? null : null),
    [snap.activeGroupId, snap.groups],
  )
  const room = group ? snap.roomsByGroupId[group.id] : undefined
  const messages: BotGroupMessage[] = room?.messages ?? []

  const savedGroupDraft = getBotGroupDraft(group?.id, snap)
  const draft = savedGroupDraft.text
  const attachments = savedGroupDraft.attachments

  const [sending, setSending] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const [composerError, setComposerError] = useState<string | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [mentionTrigger, setMentionTrigger] = useState<{ start: number; query: string } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const stickToBottomRef = useRef(true)
  const pendingPrependScrollHeightRef = useRef<number | null>(null)

  const updateDraftText = useCallback((nextText: string) => {
    if (!group) return
    setBotGroupDraft(group.id, {
      text: nextText,
      attachments: getBotGroupDraft(group.id).attachments,
    })
  }, [group])

  const updateDraftAttachments = useCallback(
    (updater: (prev: BotGroupAttachmentDraft[]) => BotGroupAttachmentDraft[]) => {
      if (!group) return
      const current = getBotGroupDraft(group.id)
      setBotGroupDraft(group.id, {
        text: current.text,
        attachments: updater(current.attachments),
      })
    },
    [group],
  )

  const isGroupRunning = useMemo(() => {
    if (!group) return false
    if (group.workingBotIds.length > 0) return true
    return messages.some(msg => msg.turns.some(turn => turn.status === 'queued' || turn.status === 'streaming'))
  }, [group, messages])

  useEffect(() => {
    setMentionTrigger(null)
    setComposerError(null)
    setShowJumpBottom(false)
    stickToBottomRef.current = true
  }, [group?.id])

  // Auto-grow textarea height smoothly with content.
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const nextHeight = Math.min(180, Math.max(38, el.scrollHeight))
    el.style.height = `${nextHeight}px`
  }, [draft, group?.id])

  const lastActivityDigest = useMemo(() => {
    const last = messages[messages.length - 1]
    if (!last) return '0'
    const turnSig = last.turns
      .map(tr => `${tr.turnId}:${tr.status}:${tr.text.length}:${tr.createdThreadIds.length}:${tr.activities?.length ?? 0}`)
      .join('|')
    return `${messages.length}:${last.id}:${turnSig}`
  }, [messages])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (pendingPrependScrollHeightRef.current !== null) {
      const prevHeight = pendingPrependScrollHeightRef.current
      pendingPrependScrollHeightRef.current = null
      el.scrollTop += Math.max(0, el.scrollHeight - prevHeight)
      return
    }
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [lastActivityDigest, messages.length, group?.id])

  const membersForMention = useMemo(
    () => (group ? group.memberSnapshots.map(m => ({ id: m.botId, name: m.name, paused: m.paused })) : []),
    [group],
  )

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!group || !mentionTrigger) return []
    const q = mentionTrigger.query.trim().toLowerCase()
    const everyoneLabel = t('bots_group_mention_everyone')
    const all: MentionOption[] = [
      {
        key: '__everyone__',
        insertToken: `@${everyoneLabel} `,
        label: `@${everyoneLabel}`,
        desc: t('bots_group_mention_everyone_desc'),
        isEveryone: true,
      },
      ...group.memberSnapshots.map(m => ({
        key: m.botId,
        insertToken: `@${m.name} `,
        label: m.name,
        desc: m.description || '',
        tone: m.tone,
        glyph: m.glyph,
        avatarDataUrl: m.avatarDataUrl,
      })),
    ]
    if (!q) return all
    return all.filter(opt =>
      opt.label.toLowerCase().includes(q)
      || opt.key.toLowerCase().includes(q)
      || (opt.isEveryone && ('everyone'.includes(q) || 'all'.includes(q) || '所有人'.includes(q) || '全体'.includes(q))),
    )
  }, [group, mentionTrigger, t])

  const audienceState = useMemo(() => {
    if (!group) return null
    const raw = previewBotGroupDraftAudience(draft, group, membersForMention)
    const rawIds: string[] = raw.kind === 'everyone' || raw.kind === 'all'
      ? group.memberSnapshots.map(m => m.botId)
      : raw.kind === 'mentioned'
        ? raw.botIds
        : raw.kind === 'bot'
          ? [raw.botId]
          : []
    const targetBotIds = rawIds.filter(id => !group.memberSnapshots.find(m => m.botId === id)?.paused)
    const pausedBotIds = rawIds.filter(id => Boolean(group.memberSnapshots.find(m => m.botId === id)?.paused))
    return { kind: raw.kind, targetBotIds, pausedBotIds }
  }, [draft, group, membersForMention])

  const uploadFiles = useCallback(async (files: FileList | File[]) => {
    if (!group) return
    const list = Array.from(files).slice(0, 8)
    if (list.length === 0) return
    const chatApi = (window as any)?.klaus?.chat
    if (!chatApi?.uploadFile && !chatApi?.uploadFilePath) return
    setUploadingCount(c => c + list.length)
    setComposerError(null)
    const fallbackSessionId = group.members[0]?.sessionId
    try {
      for (const file of list) {
        const localPath = typeof chatApi.localFilePath === 'function' ? chatApi.localFilePath(file) : ''
        let uploaded: any = null
        if (localPath && typeof chatApi.uploadFilePath === 'function') {
          uploaded = await chatApi.uploadFilePath(localPath, fallbackSessionId ? { sessionId: fallbackSessionId } : undefined)
        } else if (typeof chatApi.uploadFile === 'function') {
          const buf = await file.arrayBuffer()
          uploaded = await chatApi.uploadFile(file.name || 'attachment', file.type || 'application/octet-stream', buf, fallbackSessionId)
        }
        const savedPath = typeof uploaded?.path === 'string' ? uploaded.path : (typeof uploaded === 'string' ? uploaded : '')
        if (!savedPath) continue
        const isImg = Boolean(file.type?.startsWith('image/') || IMAGE_EXT_RE.test(savedPath))
        const previewUrl = isImg ? resolveAttachmentMediaUrl(savedPath, fallbackSessionId) : undefined
        updateDraftAttachments(prev => {
          if (prev.some(item => item.path === savedPath)) return prev
          return [...prev, { path: savedPath, name: file.name || basenameOfPath(savedPath), previewUrl, isImage: isImg }].slice(0, 8)
        })
      }
    } catch (error: any) {
      setComposerError(
        t('bots_group_upload_failed').replace('{error}', String(error?.message || error || 'Upload error')),
      )
    } finally {
      setUploadingCount(c => Math.max(0, c - list.length))
    }
  }, [group, t, updateDraftAttachments])

  if (snap.railSection !== 'bots' || snap.subMode !== 'group' || !group) {
    return null
  }

  const applyMentionSelection = (opt: MentionOption) => {
    const input = textareaRef.current
    if (!mentionTrigger) return
    const caret = input?.selectionStart ?? draft.length
    const nextValue = `${draft.slice(0, mentionTrigger.start)}${opt.insertToken}${draft.slice(caret)}`
    const nextCaret = mentionTrigger.start + opt.insertToken.length
    updateDraftText(nextValue)
    setMentionTrigger(null)
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus()
        textareaRef.current.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  const insertMemberChipMention = (memberName: string) => {
    const prefix = draft && !/\s$/.test(draft) ? `${draft} @${memberName} ` : `${draft}@${memberName} `
    updateDraftText(prefix)
    setMentionTrigger(null)
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus()
        textareaRef.current.setSelectionRange(prefix.length, prefix.length)
      }
    })
  }

  const handleLoadEarlier = async () => {
    if (loadingEarlier || !messages[0]) return
    setLoadingEarlier(true)
    if (scrollRef.current) {
      pendingPrependScrollHeightRef.current = scrollRef.current.scrollHeight
    }
    try {
      await loadBotGroupRoom(group.id, { beforeSequence: messages[0].sequence })
    } finally {
      setLoadingEarlier(false)
    }
  }

  const handleReplyModeSelect = (val: string) => {
    let nextReplyMode: BotGroupReplyMode = { kind: 'all' }
    if (val === 'mentions') {
      nextReplyMode = { kind: 'mentions' }
    } else if (val.startsWith('bot:')) {
      const botId = val.slice(4)
      if (group.members.some(m => m.botId === botId)) {
        nextReplyMode = { kind: 'bot', botId }
      }
    }
    void updateBotGroupProfile({ id: group.id, replyMode: nextReplyMode })
  }

  const handleSubmit = async () => {
    const trimmed = draft.trim()
    const attachmentPaths = attachments.map(a => a.path)
    if ((!trimmed && attachmentPaths.length === 0) || sending || uploadingCount > 0) return
    const snapshotDraft = { text: draft, attachments: [...attachments] }
    setSending(true)
    setComposerError(null)
    setBotGroupDraft(group.id, { text: '', attachments: [] })
    setMentionTrigger(null)
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    try {
      await sendBotGroupMessage({
        groupId: group.id,
        text: trimmed,
        ...(attachmentPaths.length > 0 ? { attachments: attachmentPaths } : {}),
      })
    } catch (error: any) {
      setBotGroupDraft(group.id, snapshotDraft)
      setComposerError(
        t('bots_group_send_failed').replace('{error}', String(error?.message || error || 'Error')),
      )
    } finally {
      setSending(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  const currentReplyModeValue = group.replyMode.kind === 'mentions'
    ? 'mentions'
    : group.replyMode.kind === 'bot' && group.members.some(m => m.botId === (group.replyMode as { kind: 'bot'; botId: string }).botId)
      ? `bot:${group.replyMode.botId}`
      : 'all'

  const replyModeDropdownItems = [
    { value: 'all', label: t('bots_group_reply_mode_short_all') },
    { value: 'mentions', label: t('bots_group_reply_mode_short_mentions') },
    ...group.memberSnapshots.map(ms => ({
      value: `bot:${ms.botId}`,
      label: t('bots_group_reply_mode_short_lead').replace('{name}', ms.name),
      leading: <BotAvatar tone={ms.tone} glyph={ms.glyph} avatarUrl={ms.avatarDataUrl} size={14} />,
    })),
  ]

  const audienceHintText = (() => {
    if (!audienceState) return ''
    if (audienceState.targetBotIds.length === 0) {
      if (audienceState.pausedBotIds.length > 0) {
        return t('bots_group_audience_hint_paused')
      }
      return group.replyMode.kind === 'mentions' ? t('bots_group_audience_hint_none') : ''
    }
    const names = audienceState.targetBotIds
      .map((id: string) => group.memberSnapshots.find(m => m.botId === id)?.name ?? id)
      .join('、')
    return t('bots_group_audience_hint_targets').replace('{names}', names)
  })()

  const audienceHintIsWarn = Boolean(
    audienceState
    && audienceState.targetBotIds.length === 0
    && (audienceState.pausedBotIds.length > 0 || (group.replyMode.kind === 'mentions' && draft.trim().length > 0)),
  )

  return (
    <div className={styles.groupStageRoot} data-bot-group-stage={group.id}>
      <div
        ref={scrollRef}
        className={styles.groupMessagesScroll}
        onScroll={e => {
          const el = e.currentTarget
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight
          stickToBottomRef.current = dist < 72
          setShowJumpBottom(dist > 140)
        }}
      >
        <div className={styles.groupMessagesColumn}>
          {group.members.length < BOT_GROUP_MEMBER_MIN && (
            <div className={styles.groupSingleMemberNotice}>
              <span>{t('bots_group_single_member_notice')}</span>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => openBotGroupSettingsInPanel(group.id)}
              >
                {t('bots_group_panel_tab_settings')}
              </button>
            </div>
          )}

          {room?.hasEarlier && messages[0] && (
            <div className={styles.groupLoadEarlierWrap}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={loadingEarlier}
                onClick={() => void handleLoadEarlier()}
              >
                {t('bots_group_load_earlier')}
              </button>
            </div>
          )}

          {messages.length === 0 ? (
            <div className={styles.groupEmptyStage}>
              <BotGroupAvatar members={group.memberSnapshots} size={46} />
              <h2 className={styles.groupEmptyTitle}>
                {t('bots_group_empty_room_title').replace('{name}', group.name)}
              </h2>
              <p className={styles.groupEmptyDesc}>{t('bots_group_empty_room_desc')}</p>
              <div className={styles.groupMemberChipRow}>
                {group.memberSnapshots.map(m => (
                  <button
                    key={m.botId}
                    type="button"
                    className={styles.groupMemberPromptChip}
                    onClick={() => insertMemberChipMention(m.name)}
                  >
                    <BotAvatar tone={m.tone} glyph={m.glyph} avatarUrl={m.avatarDataUrl} size={18} />
                    <span>@{m.name}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map(msg => {
              const visibleTurns = msg.turns.filter(tr => tr.status !== 'passed')
              const allPassed = msg.turns.length > 0 && visibleTurns.length === 0
              const msgAttachments = msg.attachments ?? []
              return (
                <div key={msg.id} className={styles.groupExchangeBlock} data-group-message-seq={msg.sequence}>
                  <div className={styles.groupHumanRow}>
                    <div className={styles.groupHumanStack}>
                      {msgAttachments.length > 0 && (
                        <div className={styles.groupHumanAttachmentGrid}>
                          {msgAttachments.map(attPath => {
                            const isImg = IMAGE_EXT_RE.test(attPath)
                            const mediaUrl = isImg ? resolveAttachmentMediaUrl(attPath, group.members[0]?.sessionId) : ''
                            return isImg && mediaUrl ? (
                              <img
                                key={attPath}
                                src={mediaUrl}
                                alt={basenameOfPath(attPath)}
                                className={styles.groupHumanAttachmentImg}
                                onClick={() => (window as any).openImageLightbox?.(mediaUrl)}
                              />
                            ) : (
                              <span key={attPath} className={styles.groupHumanAttachmentChip}>
                                <span>{basenameOfPath(attPath)}</span>
                              </span>
                            )
                          })}
                        </div>
                      )}
                      {msg.text && <div className={styles.groupHumanBubble}>{msg.text}</div>}
                    </div>
                  </div>
                  {visibleTurns.length > 0 && (
                    <div className={styles.groupTurnsStack}>
                      {visibleTurns.map(turn => (
                        <GroupMemberTurnBubble
                          key={turn.turnId}
                          groupId={group.id}
                          messageId={msg.id}
                          turn={turn}
                          onMentionBot={insertMemberChipMention}
                        />
                      ))}
                    </div>
                  )}
                  {allPassed && (
                    <div className={styles.groupAllPassedRow}>{t('bots_group_all_passed_note')}</div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>

      {showJumpBottom && (
        <div className={styles.groupScrollBottomWrap}>
          <button
            type="button"
            className={styles.groupScrollBottomBtn}
            onClick={() => {
              stickToBottomRef.current = true
              setShowJumpBottom(false)
              if (scrollRef.current) {
                scrollRef.current.scrollTop = scrollRef.current.scrollHeight
              }
            }}
          >
            <span>↓</span>
            <span>{t('bots_group_scroll_bottom')}</span>
          </button>
        </div>
      )}

      <div className={styles.groupComposerWrap}>
        <div className={styles.groupComposerInner}>
          <GroupApprovalDock group={group} />

          {composerError && (
            <div className={styles.groupComposerErrorBanner} role="alert">
              <span>{composerError}</span>
              <button
                type="button"
                className={styles.groupComposerErrorDismiss}
                onClick={() => setComposerError(null)}
              >
                ×
              </button>
            </div>
          )}

          {mentionOptions.length > 0 && (
            <div className={styles.groupMentionPopover} role="listbox">
              {mentionOptions.map((opt, idx) => (
                <button
                  key={opt.key}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={`${styles.groupMentionItem}${idx === mentionIndex ? ` ${styles.groupMentionItemActive}` : ''}`}
                  onMouseDown={e => {
                    e.preventDefault()
                    applyMentionSelection(opt)
                  }}
                >
                  {opt.isEveryone ? (
                    <BotGroupAvatar members={group.memberSnapshots} size={20} />
                  ) : (
                    <BotAvatar tone={opt.tone ?? 'cobalt'} glyph={opt.glyph ?? 'bot'} avatarUrl={opt.avatarDataUrl} size={20} />
                  )}
                  <span className={styles.groupMentionName}>{opt.label}</span>
                  {opt.desc && <span className={styles.groupMentionDesc}>{opt.desc}</span>}
                </button>
              ))}
            </div>
          )}

          <div
            className={`${styles.groupComposerBox}${dropActive ? ` ${styles.groupComposerBoxDropActive}` : ''}`}
            onDragOver={e => {
              if (e.dataTransfer?.types?.includes('Files')) {
                e.preventDefault()
                setDropActive(true)
              }
            }}
            onDragLeave={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDropActive(false)
              }
            }}
            onDrop={e => {
              setDropActive(false)
              if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
                e.preventDefault()
                void uploadFiles(e.dataTransfer.files)
              }
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={e => {
                if (e.target.files && e.target.files.length > 0) {
                  void uploadFiles(e.target.files)
                  e.target.value = ''
                }
              }}
            />

            {attachments.length > 0 && (
              <div className={styles.groupComposerAttachments}>
                {attachments.map(att => (
                  <div key={att.path} className={styles.groupComposerAttachmentCard}>
                    {att.isImage && att.previewUrl && (
                      <img src={att.previewUrl} alt={att.name} className={styles.groupComposerAttachmentThumb} />
                    )}
                    <span className={styles.groupComposerAttachmentName}>{att.name}</span>
                    <button
                      type="button"
                      className={styles.groupComposerAttachmentRemove}
                      aria-label={t('bots_group_remove_attachment')}
                      onClick={() => updateDraftAttachments(prev => prev.filter(item => item.path !== att.path))}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              className={styles.groupComposerTextarea}
              value={draft}
              placeholder={t('bots_group_composer_placeholder').replace('{name}', group.name)}
              onPaste={e => {
                const items = Array.from(e.clipboardData?.items ?? [])
                const fileObjs = items
                  .filter(item => item.kind === 'file')
                  .map(item => item.getAsFile())
                  .filter((f): f is File => Boolean(f))
                if (fileObjs.length > 0) {
                  e.preventDefault()
                  void uploadFiles(fileObjs)
                }
              }}
              onChange={e => {
                const val = e.target.value
                const caret = e.target.selectionStart ?? val.length
                updateDraftText(val)
                const trig = detectActiveBotGroupMentionQuery(val, caret, membersForMention)
                setMentionTrigger(trig ? { start: trig.start, query: trig.query } : null)
                setMentionIndex(0)
              }}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return
                if (mentionOptions.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setMentionIndex(i => (i + 1) % mentionOptions.length)
                    return
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setMentionIndex(i => (i - 1 + mentionOptions.length) % mentionOptions.length)
                    return
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    const picked = mentionOptions[mentionIndex] ?? mentionOptions[0]
                    if (picked) {
                      e.preventDefault()
                      applyMentionSelection(picked)
                      return
                    }
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setMentionTrigger(null)
                    return
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
            />

            <div className={styles.groupComposerFooter}>
              <div className={styles.groupComposerLeftControls}>
                <button
                  type="button"
                  className={styles.groupAttachBtn}
                  disabled={uploadingCount > 0}
                  aria-label={t('bots_group_attach')}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploadingCount > 0 ? (
                    <span className={styles.miniSpinRing} aria-hidden="true" />
                  ) : (
                    <Icon name="plus" size={14} />
                  )}
                </button>

                <DropdownSelect
                  triggerId={`group-composer-reply-mode-${group.id}`}
                  size="xs"
                  align="start"
                  value={currentReplyModeValue}
                  ariaLabel={t('bots_group_reply_mode_label')}
                  items={replyModeDropdownItems}
                  onChange={handleReplyModeSelect}
                />

                {audienceHintText && (
                  <span
                    className={`${styles.groupAudiencePreview}${audienceHintIsWarn ? ` ${styles.groupAudiencePreviewWarn}` : ''}`}
                    data-group-audience-preview="true"
                  >
                    {audienceHintText}
                  </span>
                )}
              </div>

              <div className={styles.groupComposerActions}>
                {isGroupRunning && (
                  <button
                    type="button"
                    className={styles.groupStopBtn}
                    onClick={() => void stopBotGroupExecution(group.id)}
                  >
                    <span className={styles.groupStopSquare} aria-hidden="true" />
                    <span>{t('bots_group_stop')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={styles.groupSendBtn}
                  disabled={(!draft.trim() && attachments.length === 0) || sending || uploadingCount > 0 || audienceHintIsWarn}
                  aria-label={t('bots_group_send')}
                  onClick={() => void handleSubmit()}
                >
                  <Icon name="send-arrow" size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

class GroupStageErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[BotGroupRoomStage]', error, info)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className={styles.groupStageRoot} data-bot-group-error="true">
          <div className={styles.groupEmptyStage}>
            <p className={styles.groupTurnErrorNote}>{this.state.error.message}</p>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export function BotGroupRoomStage() {
  return (
    <GroupStageErrorBoundary>
      <BotGroupRoomStageBody />
    </GroupStageErrorBoundary>
  )
}
