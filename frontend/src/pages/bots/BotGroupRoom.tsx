import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DropdownSelect } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { listPendingPromptsForSessions, subscribeSessionApprovalPrompts, type SessionPendingPromptItem } from '../../chat/approval-prompts-bridge'
import { decideComposerPaste } from '../../chat/composer/clipboard-paste'
import { composerKeyWasHandled, installContenteditableTextControl, type ComposerTextControl, type ContenteditableToken } from '../../chat/composer/contenteditable-control'
import { resolveDeferredSend } from '../../chat/composer/deferred-send'
import { resolveFileCardBadge } from '../../chat/composer/file-card-visuals'
import { hideGlobalDropOverlay } from '../../chat/composer/file-drop'
import { isLargePastedText, PASTE_RESTORE_CHAR_LIMIT, pastedTextPreview } from '../../chat/composer/pasted-text'
import { applyComposerSubmitState, composerSubmitState } from '../../chat/composer/submit-state'
import { imagePreviewOptionsFromElement, openImagePreview } from '../../chat/image-preview'
import { renderMarkdownHtml } from '../../chat/markdown'
import { QuoteSelectionToolbar } from '../../chat/transcript/quote-selection'
import { shouldShowScrollToTop } from '../../chat/transcript/scroll-to-top'
import { botGroupQuoteText } from '../../i18n/bot-group-quote-messages'
import { ensureTranscriptReadingMessages } from '../../i18n/transcript-reading-messages'
import { icon as klausIcon } from '../../icons/registry'
import { useT } from '../../i18n'
import {
  BOT_GROUP_BROADCAST_KEYWORDS,
  BOT_GROUP_MAX_QUOTES_PER_MESSAGE,
  BOT_GROUP_MEMBER_MIN,
  BOT_GROUP_QUOTE_MAX_CHARS,
  detectActiveBotGroupMentionQuery,
  formatDefaultBotGroupName,
  isRemoteWorkerHostId,
  isStreamingPassPrefix,
  parseWorkerSessionKey,
  type BotGlyph,
  type BotGroupMemberSnapshot,
  type BotGroupMessage,
  type BotGroupQuote,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotGroupTurnActivity,
  type BotGroupTurnRecord,
  type BotTone,
} from '../../../../shared/bots'
import { AsyncButtonContent, useAsyncFlag } from '../../components/AsyncAction'
import { BotGroupAvatarPicker } from './BotAppearancePicker'
import { BOT_TONE_COLORS, BotAvatar, BotGroupAvatar } from './BotAvatar'
import { FieldInfoButton } from './FieldInfoButton'
import { computeGroupScrollMetrics, computeGroupScrollSync } from './group-scroll'
import {
  createBotGroupAndOpen,
  findBotById,
  findLinkedItemForDispatchedSession,
  findTrackedWorkerForDispatchedSession,
  getBotGroupDraft,
  jumpFromBotToSession,
  loadBotGroupRoom,
  notifyBotActionErrorOnce,
  openBotCreateView,
  openBotGroupSettingsInPanel,
  resolveBotCardStatusBadge,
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
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(null)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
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
        ...(avatarDataUrl ? { avatarDataUrl } : {}),
        replyMode,
      })
    } catch (error) {
      notifyBotActionErrorOnce(error)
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
              <button
                type="button"
                className={`${styles.identityAvatarBtn}${appearanceOpen ? ` ${styles.identityAvatarBtnOpen}` : ''}`}
                data-bot-group-appearance-toggle="true"
                aria-expanded={appearanceOpen}
                aria-label={t('bots_group_avatar_label')}
                disabled={submitting}
                onClick={() => setAppearanceOpen(prev => !prev)}
              >
                <BotGroupAvatar members={selectedBots} avatarUrl={avatarDataUrl} size={26} />
                <span className={styles.identityAvatarEditBadge} aria-hidden="true">
                  <Icon name="edit" size={10} />
                </span>
              </button>
              <input
                id="bots-create-group-name"
                type="text"
                className={styles.input}
                value={name}
                placeholder={defaultNamePreview || t('bots_group_name_placeholder')}
                onChange={e => setName(e.target.value)}
              />
            </div>

            {appearanceOpen ? (
              <div className={styles.appearancePopoverWrap}>
                <BotGroupAvatarPicker
                  compact
                  members={selectedBots}
                  avatarDataUrl={avatarDataUrl}
                  onAvatarChange={setAvatarDataUrl}
                  disabled={submitting}
                />
                <div className={styles.appearanceDoneRow}>
                  <button
                    type="button"
                    className={styles.panelLinkBtn}
                    data-bot-group-appearance-done="true"
                    onClick={() => setAppearanceOpen(false)}
                  >
                    {t('bots_config_done')}
                  </button>
                </div>
              </div>
            ) : null}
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
              aria-busy={submitting || undefined}
              disabled={submitting || selectedBotIds.length < BOT_GROUP_MEMBER_MIN}
              onClick={() => void handleSubmit()}
            >
              <AsyncButtonContent busy={submitting} busyLabel={t('bots_group_create_submitting')}>
                {t('bots_group_create_submit')}
              </AsyncButtonContent>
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
  const parsed = parseWorkerSessionKey(threadId)
  const sessionKey = parsed.sessionKey || threadId
  const item = snap.dispatchedSessions.find(row => row.id === sessionKey)
    ?? (!parsed.isRemote ? snap.dispatchedSessions.find(row => row.id === threadId) : undefined)
  const known = (typeof window !== 'undefined'
    ? ((window as any).getKnownSessionInfo?.(sessionKey) ?? (!parsed.isRemote ? (window as any).getKnownSessionInfo?.(threadId) : null))
    : null) || null
  const resolvedHostId = parsed.isRemote
    ? parsed.hostId
    : (item?.hostId && isRemoteWorkerHostId(item.hostId) ? item.hostId : null)
  const hostLabel = resolvedHostId ? (item?.hostName || resolvedHostId) : null
  const title = item?.title || (typeof known?.title === 'string' && known.title.trim() ? known.title.trim() : '') || t('bots_card_enter_session')
  const projectLabel = item?.projectName || t('bots_card_regular_chat')
  const waiting = Boolean(item?.waiting)
  const working = Boolean(item?.working ?? known?.isWorking)
  const linkedItem = findLinkedItemForDispatchedSession(sessionKey, snap)
    ?? (!parsed.isRemote ? findLinkedItemForDispatchedSession(threadId, snap) : null)
  const trackedWorker = findTrackedWorkerForDispatchedSession(sessionKey, snap)
    ?? (!parsed.isRemote ? findTrackedWorkerForDispatchedSession(threadId, snap) : null)
  const statusBadge = resolveBotCardStatusBadge({
    waiting,
    working,
    hasSessionRecord: Boolean(item || known),
    linkedItem,
    trackedWorker,
  })
  const statusLabel = statusBadge.labelKey ? t(statusBadge.labelKey) : ''
  const statusCls = statusBadge.kind === 'waiting' || statusBadge.kind === 'rate_waiting'
    ? styles.statusWaiting
    : statusBadge.kind === 'working'
      ? styles.statusWorking
      : statusBadge.kind === 'failed'
        ? styles.statusFailed
        : styles.statusDone

  return (
    <div className={styles.inlineTaskCard} data-bot-dispatched-thread-id={sessionKey}>
      <div className={styles.taskMain}>
        <div className={styles.taskTitleLine}>
          <span className={styles.taskTitle}>{title}</span>
          {statusBadge.kind !== 'unknown' && (
            <span className={`${styles.statusBadge} ${statusCls}`}>{statusLabel}</span>
          )}
        </div>
        <div className={styles.taskSubline}>
          {hostLabel && (
            <span>
              {hostLabel}
              {item?.remoteOffline ? ` (${t('bots_remote_host_offline')})` : ''}
              {' · '}
            </span>
          )}
          <span>{projectLabel}</span>
          {item?.gitBranch && <span>· {item.gitBranch}</span>}
        </div>
      </div>
      <div className={styles.taskActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          data-created-thread-id={parsed.threadId || threadId}
          {...(resolvedHostId ? { 'data-created-thread-host-id': resolvedHostId } : {})}
          onClick={() => jumpFromBotToSession(sessionKey, botId)}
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

  const figure = target.closest<HTMLElement>('[data-media-figure="1"]')
  const img = figure?.querySelector<HTMLImageElement>('img') ?? target.closest<HTMLImageElement>('img')
  if (img && img.src) {
    e.preventDefault()
    openImagePreview(
      img.currentSrc || img.src,
      figure ? imagePreviewOptionsFromElement(figure, e.currentTarget) : { source: { alt: img.alt || undefined } },
    )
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

export const BOT_GROUP_QUOTABLE_SELECTOR = '[data-bot-group-quotable="true"]'

export function buildBotGroupQuoteFromElement(
  selectedText: string,
  sourceEl: Element | null | undefined,
  fallbackUserLabel = botGroupQuoteText('quote_speaker_you'),
): BotGroupQuote | null {
  const text = selectedText.trim().slice(0, BOT_GROUP_QUOTE_MAX_CHARS)
  if (!text || !sourceEl) return null
  const speakerKind = sourceEl.getAttribute('data-quote-speaker-kind') === 'bot' ? 'bot' : 'user'
  const botId = sourceEl.getAttribute('data-quote-bot-id')?.trim() || undefined
  const rawSpeakerName = sourceEl.getAttribute('data-quote-speaker-name')?.trim() || ''
  const speakerName = rawSpeakerName || (speakerKind === 'bot' ? (botId || 'Bot') : fallbackUserLabel)
  const messageId = sourceEl.getAttribute('data-quote-message-id')?.trim() || undefined
  const turnId = sourceEl.getAttribute('data-quote-turn-id')?.trim() || undefined
  return {
    speakerName,
    speakerKind,
    ...(botId ? { botId } : {}),
    text,
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
  }
}

function quoteSingleLinePreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function GroupSentQuoteCard({ quote }: { quote: BotGroupQuote }) {
  const [expanded, setExpanded] = useState(false)
  const speakerLabel = quote.speakerKind === 'user'
    ? (quote.speakerName && quote.speakerName !== 'Owner' ? quote.speakerName : botGroupQuoteText('quote_speaker_you'))
    : quote.speakerName
  const preview = quoteSingleLinePreview(quote.text)

  return (
    <button
      type="button"
      className={`${styles.groupSentQuoteCard}${expanded ? ` ${styles.groupSentQuoteCardExpanded}` : ''}`}
      data-group-sent-quote-card="true"
      data-quote-speaker-kind={quote.speakerKind}
      data-quote-expanded={expanded ? 'true' : 'false'}
      aria-expanded={expanded}
      aria-label={botGroupQuoteText(expanded ? 'quote_collapse_aria' : 'quote_view_full_aria')}
      onClick={() => setExpanded(prev => !prev)}
    >
      <span className={styles.groupSentQuoteHeader}>
        <span className={styles.groupSentQuoteSpeakerWrap}>
          <Icon name="quoted-text" size={12} />
          <span className={styles.groupSentQuoteSpeaker}>{speakerLabel}</span>
        </span>
        <span className={styles.groupSentQuoteChevron} aria-hidden="true">
          <Icon name="chevron-down" size={12} />
        </span>
      </span>
      {expanded ? (
        <span className={styles.groupSentQuoteFull} data-group-sent-quote-full="true">
          {quote.text}
        </span>
      ) : (
        <span className={styles.groupSentQuotePreview} data-group-sent-quote-preview="true">
          {preview}
        </span>
      )}
    </button>
  )
}

function GroupMemberTurnBubble({
  groupId,
  messageId,
  turn,
  fallbackSessionId,
  onMentionBot,
  onQuoteTurn,
}: {
  groupId: string
  messageId: string
  turn: BotGroupTurnRecord
  fallbackSessionId?: string
  onMentionBot: (botName: string) => void
  onQuoteTurn: (quote: BotGroupQuote) => void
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
  const mediaSessionId = turn.sessionId || fallbackSessionId || liveBot?.homeSessionId || `group-${groupId}`
  const html = useMemo(
    () => (cleanedText ? enhanceGroupMarkdownHtml(renderMarkdownHtml(cleanedText, mediaSessionId), copyCodeLabel) : ''),
    [cleanedText, mediaSessionId, copyCodeLabel],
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

  const { busy: stoppingTurn, run: runStopTurn } = useAsyncFlag()

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await retryBotGroupTurn(groupId, messageId, turn.botId)
    } catch (error) {
      notifyBotActionErrorOnce(error)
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
    } catch (error) {
      notifyBotActionErrorOnce(error)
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
              aria-busy={stoppingTurn || undefined}
              disabled={stoppingTurn}
              onClick={() => void runStopTurn(() => stopBotGroupExecution(groupId, turn.botId), { onError: notifyBotActionErrorOnce })}
            >
              <AsyncButtonContent busy={stoppingTurn} busyLabel={t('bots_group_stopping')}>
                {t('bots_group_stop')}
              </AsyncButtonContent>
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
            data-bot-group-quotable="true"
            data-quote-speaker-name={speakerName}
            data-quote-speaker-kind="bot"
            data-quote-bot-id={turn.botId}
            data-quote-message-id={messageId}
            data-quote-turn-id={turn.turnId}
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
                data-group-turn-quote={turn.turnId}
                onClick={() => onQuoteTurn({
                  speakerName,
                  speakerKind: 'bot',
                  botId: turn.botId,
                  text: cleanedText.slice(0, BOT_GROUP_QUOTE_MAX_CHARS),
                  messageId,
                  turnId: turn.turnId,
                })}
              >
                <Icon name="quoted-text" size={12} />
                <span>{botGroupQuoteText('quote_btn')}</span>
              </button>
            )}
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
                aria-busy={retrying || undefined}
                disabled={retrying}
                data-group-turn-retry={turn.turnId}
                onClick={() => void handleRetry()}
              >
                <AsyncButtonContent busy={retrying} busyLabel={t('bots_group_turn_retrying')}>
                  <span>{t('bots_group_turn_retry')}</span>
                </AsyncButtonContent>
              </button>
            )}
            {canResumeAndRetry && (
              <button
                type="button"
                className={styles.groupTurnActionBtn}
                aria-busy={retrying || undefined}
                disabled={retrying}
                onClick={() => void handleResumeAndRetry()}
              >
                <AsyncButtonContent busy={retrying} busyLabel={t('bots_group_turn_retrying')}>
                  <span>{t('bots_group_turn_resume_bot')}</span>
                </AsyncButtonContent>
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

const GROUP_MENTION_ASCII_CHAR_RE = /^[A-Za-z0-9_-]$/
const GROUP_MENTION_EMAIL_OR_PATH_BEFORE_AT_RE = /[A-Za-z0-9_./@-]|＠$/

function hasValidGroupMentionTail(nameOrKeyword: string, tail: string): boolean {
  if (!tail) return true
  const lastChar = nameOrKeyword.slice(-1)
  if (GROUP_MENTION_ASCII_CHAR_RE.test(lastChar)) {
    return !GROUP_MENTION_ASCII_CHAR_RE.test(tail[0] ?? '')
  }
  return true
}

function botMentionGlyphSvg(glyph: BotGlyph): string {
  switch (glyph) {
    case 'code':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="5.25 4.75 2 8 5.25 11.25"/><polyline points="10.75 4.75 14 8 10.75 11.25"/><line x1="9" y1="3.5" x2="7" y2="12.5"/></svg>'
    case 'video':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.75" width="8.75" height="8.5" rx="2"/><polygon points="10.75 6.75 14.25 4.75 14.25 11.25 10.75 9.25"/></svg>'
    case 'ops':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.25" y="3" width="11.5" height="4" rx="1.25"/><rect x="2.25" y="9" width="11.5" height="4" rx="1.25"/><circle cx="4.75" cy="5" r="0.7" fill="currentColor" stroke="none"/><circle cx="4.75" cy="11" r="0.7" fill="currentColor" stroke="none"/></svg>'
    case 'pen':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.75 2.75l2.5 2.5L5.5 13H3v-2.5l7.75-7.75z"/></svg>'
    case 'radar':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.25"/><line x1="8" y1="8" x2="11.9" y2="4.1"/></svg>'
    case 'sparkle':
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.25l1.45 4.05L13.5 7.75l-4.05 1.45L8 13.25 6.55 9.2 2.5 7.75l4.05-1.45L8 2.25z"/></svg>'
    case 'bot':
    default:
      return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" y1="1.8" x2="8" y2="3.75"/><rect x="2.75" y="3.75" width="10.5" height="9" rx="2.6"/><circle cx="6.1" cy="8" r="0.9" fill="currentColor" stroke="none"/><circle cx="9.9" cy="8" r="0.9" fill="currentColor" stroke="none"/><path d="M6.4 10.45h3.2"/></svg>'
  }
}

function createGroupMentionTokenElement(
  doc: Document,
  rawText: string,
  member: BotGroupMemberSnapshot | null,
  groupAvatarUrl?: string | null,
): HTMLElement {
  const chip = doc.createElement('span')
  chip.className = 'slash-token composer-reference-token is-bot-reference is-context-chip'
  chip.setAttribute('data-bot-group-mention-chip', member ? member.botId : '__everyone__')
  const tile = doc.createElement('span')
  tile.className = 'slash-chip-tile'
  tile.setAttribute('aria-hidden', 'true')
  if (member) {
    const palette = BOT_TONE_COLORS[member.tone] ?? BOT_TONE_COLORS.cobalt
    tile.style.background = palette.bg
    tile.style.color = palette.fg
    tile.style.boxShadow = `inset 0 0 0 0.5px ${palette.ring}`
    const cleanUrl = typeof member.avatarDataUrl === 'string' && member.avatarDataUrl.trim() ? member.avatarDataUrl.trim() : ''
    if (cleanUrl) {
      const img = doc.createElement('img')
      img.src = cleanUrl
      img.alt = ''
      img.addEventListener?.('error', () => {
        tile.innerHTML = botMentionGlyphSvg(member.glyph)
      }, { once: true })
      tile.appendChild(img)
    } else {
      tile.innerHTML = botMentionGlyphSvg(member.glyph)
    }
  } else {
    const cleanGroupUrl = typeof groupAvatarUrl === 'string' && groupAvatarUrl.trim() ? groupAvatarUrl.trim() : ''
    if (cleanGroupUrl) {
      const img = doc.createElement('img')
      img.src = cleanGroupUrl
      img.alt = ''
      img.addEventListener?.('error', () => {
        tile.style.color = 'currentColor'
        tile.innerHTML = klausIcon('sb-rail-bots')
      }, { once: true })
      tile.appendChild(img)
    } else {
      tile.style.color = 'currentColor'
      tile.innerHTML = klausIcon('sb-rail-bots')
    }
  }
  const label = doc.createElement('span')
  label.className = 'slash-token-label'
  label.textContent = rawText
  chip.append(tile, label)
  return chip
}

export function resolveBotGroupMentionTokens(
  text: string,
  members: readonly BotGroupMemberSnapshot[],
  everyoneLabel: string,
  doc: Document,
  groupAvatarUrl?: string | null,
): ContenteditableToken[] {
  if (!text) return []
  const sortedMembers = [...members]
    .filter(m => m.botId && m.name.trim())
    .sort((a, b) => b.name.trim().length - a.name.trim().length)
  const broadcastKeywords = Array.from(
    new Set([everyoneLabel.trim(), ...BOT_GROUP_BROADCAST_KEYWORDS].filter(Boolean)),
  ).sort((a, b) => b.length - a.length)

  const tokens: ContenteditableToken[] = []
  const atRe = /[@＠]/gu
  let lastConsumedEnd = -1
  for (const match of text.matchAll(atRe)) {
    const atIndex = match.index ?? 0
    if (atIndex < lastConsumedEnd) continue
    if (atIndex > 0 && atIndex !== lastConsumedEnd) {
      const prevChar = text[atIndex - 1] ?? ''
      if (GROUP_MENTION_EMAIL_OR_PATH_BEFORE_AT_RE.test(prevChar)) continue
    }
    const afterAt = text.slice(atIndex + 1)
    let matchedBroadcastLen = 0
    for (const kw of broadcastKeywords) {
      if (afterAt.slice(0, kw.length).toLocaleLowerCase() === kw.toLocaleLowerCase()) {
        if (hasValidGroupMentionTail(kw, afterAt.slice(kw.length))) {
          matchedBroadcastLen = Math.max(matchedBroadcastLen, 1 + kw.length)
        }
      }
    }
    let matchedMember: { member: BotGroupMemberSnapshot; len: number } | null = null
    for (const member of sortedMembers) {
      const cleanName = member.name.trim()
      const candidate = afterAt.slice(0, cleanName.length)
      if (candidate.toLocaleLowerCase() !== cleanName.toLocaleLowerCase()) continue
      if (hasValidGroupMentionTail(cleanName, afterAt.slice(cleanName.length))) {
        matchedMember = { member, len: 1 + cleanName.length }
        break
      }
    }
    if (matchedMember && matchedMember.len >= matchedBroadcastLen) {
      const rawValue = text.slice(atIndex, atIndex + matchedMember.len)
      tokens.push({
        start: atIndex,
        end: atIndex + matchedMember.len,
        value: rawValue,
        element: createGroupMentionTokenElement(doc, rawValue, matchedMember.member),
        data: { kind: 'bot-group-mention', id: matchedMember.member.botId, text: rawValue },
      })
      lastConsumedEnd = atIndex + matchedMember.len
    } else if (matchedBroadcastLen > 0) {
      const rawValue = text.slice(atIndex, atIndex + matchedBroadcastLen)
      tokens.push({
        start: atIndex,
        end: atIndex + matchedBroadcastLen,
        value: rawValue,
        element: createGroupMentionTokenElement(doc, rawValue, null, groupAvatarUrl),
        data: { kind: 'bot-group-mention', id: '__everyone__', text: rawValue },
      })
      lastConsumedEnd = atIndex + matchedBroadcastLen
    }
  }
  return tokens
}

function formatAttachmentBytes(size?: number): string {
  if (!Number.isFinite(size) || (size ?? 0) <= 0) return ''
  const n = Number(size)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function clipboardFilesFromData(data: DataTransfer | null): File[] {
  if (!data) return []
  const items = Array.from(data.items ?? [])
  const fromItems = items
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter((f): f is File => Boolean(f))
  if (fromItems.length > 0) return fromItems
  return Array.from(data.files ?? [])
}

function clipboardLooksLikeFile(data: DataTransfer | null): boolean {
  if (!data) return false
  const types = Array.from(data.types ?? [])
  return types.includes('Files') || types.includes('public.file-url') || types.includes('text/uri-list')
}

function clipboardUriFilePaths(data: DataTransfer | null): string[] {
  const raw = data?.getData?.('text/uri-list') || ''
  if (!raw) return []
  const paths: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.startsWith('file://')) continue
    try {
      const url = new URL(trimmed)
      if (url.protocol === 'file:') paths.push(decodeURIComponent(url.pathname))
    } catch {
      // Ignore malformed URI lines.
    }
  }
  return paths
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
  const isGroupStageVisible = snap.railSection === 'bots' && snap.subMode === 'group' && Boolean(group)
  const room = group ? snap.roomsByGroupId[group.id] : undefined
  const messages: BotGroupMessage[] = room?.messages ?? []

  const savedGroupDraft = getBotGroupDraft(group?.id, snap)
  const draft = savedGroupDraft.text
  const attachments = savedGroupDraft.attachments
  const draftQuotes = savedGroupDraft.quotes ?? []

  const [sending, setSending] = useState(false)
  const [stoppingGroup, setStoppingGroup] = useState(false)
  const [continuingGroup, setContinuingGroup] = useState(false)
  const [waitingForUpload, setWaitingForUpload] = useState(false)
  const [escArmed, setEscArmed] = useState(false)
  const [isComposing, setIsComposing] = useState(false)
  const [uploadingCount, setUploadingCount] = useState(0)
  const [composerError, setComposerError] = useState<string | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const [showJumpTop, setShowJumpTop] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [mentionTrigger, setMentionTrigger] = useState<{ start: number; query: string } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)

  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const stageRootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const messagesColumnRef = useRef<HTMLDivElement>(null)
  const setScrollNode = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    setScrollEl(el)
  }, [])
  const editorRootRef = useRef<HTMLDivElement>(null)
  const editorControlRef = useRef<ComposerTextControl | null>(null)
  const voiceBtnRef = useRef<HTMLButtonElement>(null)
  const sendBtnRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const escArmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stopRequestedDuringSendRef = useRef(false)
  const stickToBottomRef = useRef(true)
  const lastVisibleGroupKeyRef = useRef<string | null>(null)
  const pendingPrependScrollHeightRef = useRef<number | null>(null)

  const clearEscArm = useCallback(() => {
    if (escArmTimerRef.current !== null) {
      clearTimeout(escArmTimerRef.current)
      escArmTimerRef.current = null
    }
    setEscArmed(false)
  }, [])

  const armEscStop = useCallback(() => {
    if (escArmTimerRef.current !== null) clearTimeout(escArmTimerRef.current)
    setEscArmed(true)
    escArmTimerRef.current = setTimeout(() => {
      escArmTimerRef.current = null
      setEscArmed(false)
    }, 2000)
  }, [])

  useEffect(() => () => {
    if (escArmTimerRef.current !== null) clearTimeout(escArmTimerRef.current)
  }, [])

  const updateDraftText = useCallback((nextText: string) => {
    if (!group) return
    const current = getBotGroupDraft(group.id)
    setBotGroupDraft(group.id, {
      text: nextText,
      attachments: current.attachments,
      quotes: current.quotes ?? [],
    })
  }, [group])

  const updateDraftAttachments = useCallback(
    (updater: (prev: BotGroupAttachmentDraft[]) => BotGroupAttachmentDraft[]) => {
      if (!group) return
      const current = getBotGroupDraft(group.id)
      setBotGroupDraft(group.id, {
        text: current.text,
        attachments: updater(current.attachments),
        quotes: current.quotes ?? [],
      })
    },
    [group],
  )

  const focusComposerEnd = useCallback(() => {
    const focusNow = () => {
      const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
      if (!el) return
      el.focus()
      const len = typeof el.value === 'string' ? el.value.length : 0
      try {
        el.setSelectionRange?.(len, len)
      } catch {
        // Ignore non-selectable nodes in synthetic test environments.
      }
    }
    focusNow()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(focusNow)
    }
  }, [])

  const appendDraftQuote = useCallback((quote: BotGroupQuote) => {
    if (!group) return
    const text = quote.text.trim().slice(0, BOT_GROUP_QUOTE_MAX_CHARS)
    if (!text) return
    const normalized: BotGroupQuote = { ...quote, text }
    const current = getBotGroupDraft(group.id)
    const existingQuotes = current.quotes ?? []
    const alreadyExists = existingQuotes.some(q => (
      q.text === normalized.text
      && q.speakerKind === normalized.speakerKind
      && (q.botId ?? '') === (normalized.botId ?? '')
      && (q.messageId ?? '') === (normalized.messageId ?? '')
      && (q.turnId ?? '') === (normalized.turnId ?? '')
    ))
    if (!alreadyExists) {
      if (existingQuotes.length >= BOT_GROUP_MAX_QUOTES_PER_MESSAGE) {
        setComposerError(
          botGroupQuoteText('quote_limit_reached').replace('{max}', String(BOT_GROUP_MAX_QUOTES_PER_MESSAGE)),
        )
        focusComposerEnd()
        return
      }
      setComposerError(null)
      setBotGroupDraft(group.id, {
        text: current.text,
        attachments: current.attachments,
        quotes: [...existingQuotes, normalized],
      })
    }
    focusComposerEnd()
  }, [group, focusComposerEnd])

  const removeDraftQuote = useCallback((index: number) => {
    if (!group) return
    const current = getBotGroupDraft(group.id)
    const existingQuotes = current.quotes ?? []
    if (index < 0 || index >= existingQuotes.length) return
    setComposerError(null)
    setBotGroupDraft(group.id, {
      text: current.text,
      attachments: current.attachments,
      quotes: existingQuotes.filter((_, idx) => idx !== index),
    })
  }, [group])

  const handleSelectionAddToChat = useCallback((selectedText: string, sourceEl: Element) => {
    const quote = buildBotGroupQuoteFromElement(selectedText, sourceEl, botGroupQuoteText('quote_speaker_you'))
    if (quote) appendDraftQuote(quote)
  }, [appendDraftQuote])

  const isGroupRunning = useMemo(() => {
    if (!group) return false
    if (group.workingBotIds.length > 0) return true
    return messages.some(msg => msg.turns.some(turn => turn.status === 'queued' || turn.status === 'streaming'))
  }, [group, messages])

  useEffect(() => {
    if (!isGroupRunning && !sending) {
      setStoppingGroup(false)
      clearEscArm()
    }
  }, [isGroupRunning, sending, clearEscArm])

  useEffect(() => {
    setMentionTrigger(null)
    setComposerError(null)
    setShowJumpBottom(false)
    setStoppingGroup(false)
    setContinuingGroup(false)
    setWaitingForUpload(false)
    setIsComposing(false)
    stopRequestedDuringSendRef.current = false
    clearEscArm()
  }, [group?.id, clearEscArm])

  const lastActivityDigest = useMemo(() => {
    if (messages.length === 0) return '0'
    const tail = messages.slice(-6)
    const sig = tail
      .map(msg => {
        const turnSig = msg.turns
          .map(tr => `${tr.turnId}:${tr.status}:${tr.text.length}:${tr.createdThreadIds.length}:${tr.activities?.length ?? 0}`)
          .join('|')
        return `${msg.id}:${msg.attachments?.length ?? 0}:${turnSig}`
      })
      .join(';')
    return `${messages.length}:${sig}`
  }, [messages])

  const pinScrollToBottomIfSticking = useCallback(() => {
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current || pendingPrependScrollHeightRef.current !== null) return
    if (el.scrollHeight <= 0 || el.clientHeight <= 0) return
    el.scrollTop = el.scrollHeight
    setShowJumpBottom(false)
    setShowJumpTop(shouldShowScrollToTop({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      visible: isGroupStageVisible,
    }))
  }, [isGroupStageVisible])

  useLayoutEffect(() => {
    const visibleGroupKey = isGroupStageVisible && group ? group.id : null
    const enteringGroup = visibleGroupKey !== null && visibleGroupKey !== lastVisibleGroupKeyRef.current
    lastVisibleGroupKeyRef.current = visibleGroupKey
    const el = scrollRef.current
    if (!el || !visibleGroupKey) {
      if (enteringGroup) stickToBottomRef.current = true
      return
    }
    const sync = computeGroupScrollSync({
      enteringGroup,
      stickToBottom: stickToBottomRef.current,
      pendingPrependScrollHeight: pendingPrependScrollHeightRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    })
    stickToBottomRef.current = sync.nextStickToBottom
    if (sync.consumePrepend) pendingPrependScrollHeightRef.current = null
    if (enteringGroup) setShowJumpBottom(false)
    if (sync.nextScrollTop !== null) {
      el.scrollTop = sync.nextScrollTop
    }
    setShowJumpTop(shouldShowScrollToTop({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      visible: isGroupStageVisible,
    }))
    if (!sync.needsSettlingFrame || typeof requestAnimationFrame !== 'function') return
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      pinScrollToBottomIfSticking()
      raf2 = requestAnimationFrame(() => {
        pinScrollToBottomIfSticking()
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [lastActivityDigest, messages.length, group?.id, isGroupStageVisible, pinScrollToBottomIfSticking])

  // Re-pin to bottom whenever async images, markdown blocks, or container reveal grow layout height.
  useEffect(() => {
    if (!isGroupStageVisible || !group) return
    const scrollEl = scrollRef.current
    const colEl = messagesColumnRef.current
    if (!scrollEl || !colEl || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      pinScrollToBottomIfSticking()
    })
    ro.observe(colEl)
    ro.observe(scrollEl)
    return () => ro.disconnect()
  }, [isGroupStageVisible, group?.id, pinScrollToBottomIfSticking])

  const membersForMention = useMemo(
    () => (group ? group.memberSnapshots.map(m => ({ id: m.botId, name: m.name, paused: m.paused })) : []),
    [group],
  )

  const membersSnapshotRef = useRef<readonly BotGroupMemberSnapshot[]>(group?.memberSnapshots ?? [])
  membersSnapshotRef.current = group?.memberSnapshots ?? []
  const membersForMentionRef = useRef(membersForMention)
  membersForMentionRef.current = membersForMention
  const everyoneLabel = t('bots_group_mention_everyone')
  const everyoneLabelRef = useRef(everyoneLabel)
  everyoneLabelRef.current = everyoneLabel
  const updateDraftTextRef = useRef(updateDraftText)
  updateDraftTextRef.current = updateDraftText

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!group || !mentionTrigger) return []
    const q = mentionTrigger.query.trim().toLowerCase()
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
  }, [group, mentionTrigger, everyoneLabel, t])

  const uploadFilePaths = useCallback(async (paths: string[]) => {
    if (!group) return
    const list = paths.filter(Boolean).slice(0, 8)
    if (list.length === 0) return
    const chatApi = (window as any)?.klaus?.chat
    if (typeof chatApi?.uploadFilePath !== 'function') return
    setUploadingCount(c => c + list.length)
    setComposerError(null)
    const fallbackSessionId = group.members[0]?.sessionId
    try {
      for (const filePath of list) {
        const uploaded = await chatApi.uploadFilePath(filePath, fallbackSessionId ? { sessionId: fallbackSessionId } : undefined)
        const savedPath = typeof uploaded?.path === 'string' ? uploaded.path : (typeof uploaded === 'string' ? uploaded : '')
        if (!savedPath) continue
        const isImg = IMAGE_EXT_RE.test(savedPath)
        const previewUrl = isImg ? resolveAttachmentMediaUrl(savedPath, fallbackSessionId) : undefined
        updateDraftAttachments(prev => {
          if (prev.some(item => item.path === savedPath)) return prev
          return [
            ...prev,
            {
              path: savedPath,
              name: basenameOfPath(filePath) || basenameOfPath(savedPath),
              previewUrl,
              isImage: isImg,
              kind: 'file' as const,
            },
          ].slice(0, 8)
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
          return [
            ...prev,
            {
              path: savedPath,
              name: file.name || basenameOfPath(savedPath),
              previewUrl,
              isImage: isImg,
              mime: file.type || undefined,
              size: Number.isFinite(file.size) && file.size > 0 ? file.size : undefined,
              kind: 'file' as const,
            },
          ].slice(0, 8)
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

  const attachLargePastedText = useCallback(async (pasted: string) => {
    if (!group || !pasted) return
    const chatApi = (window as any)?.klaus?.chat
    setUploadingCount(c => c + 1)
    setComposerError(null)
    const fallbackSessionId = group.members[0]?.sessionId
    try {
      let savedPath = ''
      let charCount = pasted.length
      if (typeof chatApi?.pastedTextCreate === 'function') {
        const res = await chatApi.pastedTextCreate(pasted)
        if (res?.error) throw new Error(String(res.error))
        savedPath = typeof res?.path === 'string' ? res.path : ''
        if (Number.isFinite(res?.characterCount)) charCount = Number(res.characterCount)
      } else if (typeof chatApi?.uploadFile === 'function') {
        const encoded = new TextEncoder().encode(pasted)
        const buf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength)
        const res = await chatApi.uploadFile('pasted-text.txt', 'text/plain', buf, fallbackSessionId)
        savedPath = typeof res?.path === 'string' ? res.path : (typeof res === 'string' ? res : '')
      }
      if (!savedPath) return
      const preview = pastedTextPreview(pasted)
      updateDraftAttachments(prev => {
        if (prev.some(item => item.path === savedPath)) return prev
        return [
          ...prev,
          {
            path: savedPath,
            name: basenameOfPath(savedPath) || 'pasted-text.txt',
            mime: 'text/plain',
            kind: 'pasted-text' as const,
            pastedPreview: preview,
            characterCount: charCount,
          },
        ].slice(0, 8)
      })
    } catch (error: any) {
      setComposerError(
        t('bots_group_upload_failed').replace('{error}', String(error?.message || error || 'Paste error')),
      )
    } finally {
      setUploadingCount(c => Math.max(0, c - 1))
    }
  }, [group, t, updateDraftAttachments])

  const attachLargePastedTextRef = useRef(attachLargePastedText)
  attachLargePastedTextRef.current = attachLargePastedText
  const uploadFilesRef = useRef(uploadFiles)
  uploadFilesRef.current = uploadFiles
  const uploadFilePathsRef = useRef(uploadFilePaths)
  uploadFilePathsRef.current = uploadFilePaths
  const groupAvatarUrlRef = useRef<string | null>(group?.avatarDataUrl ?? null)
  groupAvatarUrlRef.current = group?.avatarDataUrl ?? null

  // Install the shared ProseMirror document editor on the group composer input.
  useLayoutEffect(() => {
    if (!isGroupStageVisible || !group) return
    const el = editorRootRef.current
    if (!el) return
    const initialText = getBotGroupDraft(group.id).text
    el.textContent = initialText
    const control = installContenteditableTextControl(
      el,
      value => resolveBotGroupMentionTokens(
        value,
        membersSnapshotRef.current,
        everyoneLabelRef.current,
        el.ownerDocument,
        groupAvatarUrlRef.current,
      ),
      {
        onLongPaste: pasted => {
          if (!isLargePastedText(pasted)) return false
          void attachLargePastedTextRef.current(pasted)
          return true
        },
      },
    )
    if (!control) return
    if (initialText) {
      control.restoreText(initialText)
    }
    editorControlRef.current = control

    const handleEditorInput = () => {
      const target = el as unknown as HTMLTextAreaElement
      const val = target.value ?? ''
      const caret = target.selectionStart ?? val.length
      clearEscArm()
      updateDraftTextRef.current(val)
      const rawTrig = detectActiveBotGroupMentionQuery(val, caret, membersForMentionRef.current)
      const committedTokens = control.readTokens()
      const trig = rawTrig && !committedTokens.some(tok => rawTrig.start >= tok.start && rawTrig.start < tok.end)
        ? rawTrig
        : null
      setMentionTrigger(trig ? { start: trig.start, query: trig.query } : null)
      setMentionIndex(0)
    }

    const handleCompositionStart = () => setIsComposing(true)
    const handleCompositionEnd = () => setIsComposing(false)

    const handleEditorPaste = async (e: ClipboardEvent) => {
      if (e.defaultPrevented) return
      const files = clipboardFilesFromData(e.clipboardData)
      const looksFileLike = clipboardLooksLikeFile(e.clipboardData)
      const uriPaths = looksFileLike ? clipboardUriFilePaths(e.clipboardData) : []
      const pastedText = e.clipboardData?.getData?.('text/plain') || e.clipboardData?.getData?.('text/uri-list') || ''
      const decision = decideComposerPaste({
        browserFileCount: files.length,
        uriPathCount: uriPaths.length,
        looksFileLike,
        largeText: isLargePastedText(pastedText),
      })
      if (!decision.preventBrowserDefault) return
      e.preventDefault()
      if (decision.route === 'browser-files') {
        void uploadFilesRef.current(files)
        return
      }
      if (decision.route === 'uri-paths') {
        void uploadFilePathsRef.current(uriPaths)
        return
      }
      if (decision.route === 'large-text') {
        void attachLargePastedTextRef.current(pastedText)
        return
      }
      const target = el as unknown as HTMLTextAreaElement
      const start = target.selectionStart ?? 0
      const end = target.selectionEnd ?? start
      const revision = control.revision
      const nativePaths = await (window as any)?.klaus?.clipboard?.readFilePaths?.().catch(() => [])
      if (editorControlRef.current !== control || control.revision !== revision) return
      if (Array.isArray(nativePaths) && nativePaths.length > 0) {
        void uploadFilePathsRef.current(nativePaths)
      } else if (pastedText) {
        control.replaceRange(start, end, pastedText, 'insertFromPaste')
      }
    }

    el.addEventListener('input', handleEditorInput)
    el.addEventListener('compositionstart', handleCompositionStart)
    el.addEventListener('compositionend', handleCompositionEnd)
    el.addEventListener('paste', handleEditorPaste)

    return () => {
      el.removeEventListener('input', handleEditorInput)
      el.removeEventListener('compositionstart', handleCompositionStart)
      el.removeEventListener('compositionend', handleCompositionEnd)
      el.removeEventListener('paste', handleEditorPaste)
      if (editorControlRef.current === control) {
        editorControlRef.current = null
      }
      control.destroy?.()
    }
  }, [isGroupStageVisible, group?.id, clearEscArm])

  // Keep external draft mutations (clear after send, error restore, external tests) synced into ProseMirror.
  useLayoutEffect(() => {
    const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
    const control = editorControlRef.current
    if (!el || !control) return
    if ((el.value ?? '') !== draft) {
      control.restoreText(draft)
    }
  }, [draft])

  // Refresh inline @mention chips if member names or avatars update while editing.
  useEffect(() => {
    editorControlRef.current?.refreshTokens()
  }, [group?.memberSnapshots, group?.avatarDataUrl, everyoneLabel])

  // Bind shared voice dictation (click-to-toggle & press-and-hold) to the group composer.
  useEffect(() => {
    if (!isGroupStageVisible || !group || typeof window === 'undefined') return
    const btn = voiceBtnRef.current
    if (!btn) return
    let cancelled = false
    let dispose: (() => void) | null = null
    void import('../../chat/voice').then(({ registerVoiceComposer }) => {
      if (cancelled || !btn.isConnected) return
      dispose = registerVoiceComposer(btn, (dictated: string) => {
        const trimmedDictated = dictated.trim()
        if (!trimmedDictated) return
        const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
        const control = editorControlRef.current
        if (el && control) {
          const currentVal = el.value ?? ''
          const start = el.selectionStart ?? currentVal.length
          const end = el.selectionEnd ?? start
          const before = currentVal.slice(0, start)
          const needsLeadingSpace = Boolean(before && !/\s$/.test(before))
          const insertStr = `${needsLeadingSpace ? ' ' : ''}${trimmedDictated}`
          control.replaceRange(start, end, insertStr, 'insertText')
          el.focus()
          const nextCaret = start + insertStr.length
          el.setSelectionRange(nextCaret, nextCaret)
        } else {
          const existing = getBotGroupDraft(group.id).text
          const needsSpace = existing && !/\s$/.test(existing)
          updateDraftTextRef.current(`${existing}${needsSpace ? ' ' : ''}${trimmedDictated}`)
        }
      })
    }).catch(() => {})
    return () => {
      cancelled = true
      dispose?.()
    }
  }, [isGroupStageVisible, group?.id])

  // Receive window-level file drops routed by chat.ts when the group room is active.
  useEffect(() => {
    if (!isGroupStageVisible || !group) return
    const host = stageRootRef.current?.closest('#bot-group-room-host') ?? stageRootRef.current
    if (!host) return
    const onHostDrop = (event: Event) => {
      setDropActive(false)
      const files = (event as CustomEvent<File[]>).detail
      if (Array.isArray(files) && files.length > 0) {
        void uploadFilesRef.current(files)
      }
    }
    const onHostPathsDrop = (event: Event) => {
      setDropActive(false)
      const paths = (event as CustomEvent<string[]>).detail
      if (Array.isArray(paths) && paths.length > 0) {
        void uploadFilePathsRef.current(paths)
      }
    }
    const onResetDrop = () => setDropActive(false)
    host.addEventListener('bot-group-attachment-drop', onHostDrop)
    host.addEventListener('bot-group-file-paths-drop', onHostPathsDrop)
    window.addEventListener('dragend', onResetDrop, true)
    window.addEventListener('blur', onResetDrop)
    return () => {
      host.removeEventListener('bot-group-attachment-drop', onHostDrop)
      host.removeEventListener('bot-group-file-paths-drop', onHostPathsDrop)
      window.removeEventListener('dragend', onResetDrop, true)
      window.removeEventListener('blur', onResetDrop)
    }
  }, [isGroupStageVisible, group?.id])

  const hasDraftContent = Boolean(draft.trim()) || attachments.length > 0 || draftQuotes.length > 0

  const continuableMessageId = useMemo(() => {
    if (isGroupRunning || sending || stoppingGroup || hasDraftContent || uploadingCount > 0) return null
    const lastMsg = messages[messages.length - 1]
    if (!lastMsg || lastMsg.turns.length === 0) return null
    const hasStoppedOrFailed = lastMsg.turns.some(tr => tr.status === 'stopped' || tr.status === 'error')
    return hasStoppedOrFailed ? lastMsg.id : null
  }, [isGroupRunning, sending, stoppingGroup, hasDraftContent, uploadingCount, messages])

  const submitState = useMemo(
    () =>
      composerSubmitState({
        ownerReady: Boolean(group),
        running: isGroupRunning,
        stopping: stoppingGroup,
        preparing: sending,
        hasContent: hasDraftContent,
        uploading: uploadingCount > 0,
        waitingForUpload,
        continueOffered: Boolean(continuableMessageId) || continuingGroup,
        continuing: continuingGroup,
        followUpMode: 'queue',
        escapeArmed: escArmed,
      }),
    [group, isGroupRunning, stoppingGroup, sending, hasDraftContent, uploadingCount, waitingForUpload, continuableMessageId, continuingGroup, escArmed],
  )

  useLayoutEffect(() => {
    const btn = sendBtnRef.current
    if (!btn) return
    applyComposerSubmitState(btn, submitState, t, { tooltip: true })
  }, [submitState, t, isGroupStageVisible, group?.id])

  const submitMessageNow = useCallback(async () => {
    if (!group || sending) return
    const liveDraft = getBotGroupDraft(group.id)
    const liveValue = (editorRootRef.current as unknown as HTMLTextAreaElement | null)?.value ?? liveDraft.text
    const trimmed = liveValue.trim()
    const attachmentPaths = liveDraft.attachments.map(a => a.path)
    const quotesToSend = liveDraft.quotes ?? []
    if (!trimmed && attachmentPaths.length === 0 && quotesToSend.length === 0) return
    if (uploadingCount > 0) {
      setWaitingForUpload(true)
      return
    }
    const snapshotDraft = {
      text: liveValue,
      attachments: [...liveDraft.attachments],
      quotes: [...quotesToSend],
    }
    stopRequestedDuringSendRef.current = false
    setWaitingForUpload(false)
    setSending(true)
    setComposerError(null)
    clearEscArm()
    editorControlRef.current?.restoreText('')
    setBotGroupDraft(group.id, { text: '', attachments: [], quotes: [] })
    setMentionTrigger(null)
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    try {
      await sendBotGroupMessage({
        groupId: group.id,
        text: trimmed,
        ...(quotesToSend.length > 0 ? { quotes: quotesToSend } : {}),
        ...(attachmentPaths.length > 0 ? { attachments: attachmentPaths } : {}),
      })
      if (stopRequestedDuringSendRef.current) {
        stopRequestedDuringSendRef.current = false
        await stopBotGroupExecution(group.id)
      }
    } catch (error: any) {
      editorControlRef.current?.restoreText(snapshotDraft.text)
      setBotGroupDraft(group.id, snapshotDraft)
      setComposerError(
        t('bots_group_send_failed').replace('{error}', String(error?.message || error || 'Error')),
      )
    } finally {
      stopRequestedDuringSendRef.current = false
      setSending(false)
      setStoppingGroup(false)
      requestAnimationFrame(() => editorRootRef.current?.focus())
    }
  }, [group, sending, uploadingCount, clearEscArm, t])

  useEffect(() => {
    if (!waitingForUpload || !group) return
    const liveDraft = getBotGroupDraft(group.id)
    const liveValue = (editorRootRef.current as unknown as HTMLTextAreaElement | null)?.value ?? liveDraft.text
    const hasSendable = Boolean(liveValue.trim()) || liveDraft.attachments.length > 0 || (liveDraft.quotes?.length ?? 0) > 0
    const decision = resolveDeferredSend(
      { invertFollowUp: false },
      uploadingCount > 0 ? [{ uploading: true }] : [],
      hasSendable,
    )
    if (decision.action === 'wait') return
    setWaitingForUpload(false)
    if (decision.action === 'send') {
      void submitMessageNow()
    }
  }, [waitingForUpload, uploadingCount, draft, attachments, group, submitMessageNow])

  if (!isGroupStageVisible || !group) {
    return null
  }

  const applyMentionSelection = (opt: MentionOption) => {
    const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
    const control = editorControlRef.current
    if (!mentionTrigger) return
    const currentText = el?.value ?? draft
    const caret = el?.selectionStart ?? currentText.length
    const nextCaret = mentionTrigger.start + opt.insertToken.length
    setMentionTrigger(null)
    if (el && control) {
      el.focus()
      control.replaceRange(mentionTrigger.start, caret, opt.insertToken, 'insertReplacementText', 'resolve')
      el.setSelectionRange(nextCaret, nextCaret)
      setMentionTrigger(null)
      return
    }
    const nextValue = `${currentText.slice(0, mentionTrigger.start)}${opt.insertToken}${currentText.slice(caret)}`
    updateDraftText(nextValue)
  }

  const insertMemberChipMention = (memberName: string) => {
    const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
    const control = editorControlRef.current
    setMentionTrigger(null)
    if (el && control) {
      const currentText = el.value ?? draft
      const start = el.selectionStart ?? currentText.length
      const end = el.selectionEnd ?? start
      const before = currentText.slice(0, start)
      const needsLeadingSpace = Boolean(before && !/\s$/.test(before))
      const tokenText = `${needsLeadingSpace ? ' ' : ''}@${memberName} `
      el.focus()
      control.replaceRange(start, end, tokenText, 'insertReplacementText', 'resolve')
      const nextCaret = start + tokenText.length
      el.setSelectionRange(nextCaret, nextCaret)
      return
    }
    const prefix = draft && !/\s$/.test(draft) ? `${draft} @${memberName} ` : `${draft}@${memberName} `
    updateDraftText(prefix)
  }

  const handleOpenAttachmentFile = async (filePath: string, fileName: string) => {
    if (!filePath) return
    const artifactsApi = (window as any)?.klaus?.artifacts
    if (!artifactsApi) return
    const fallbackSessionId = group.members[0]?.sessionId
    try {
      if (fallbackSessionId && typeof artifactsApi.authorizePreview === 'function') {
        await artifactsApi.authorizePreview(fallbackSessionId, filePath)
      }
      if (fallbackSessionId && typeof artifactsApi.openWindow === 'function') {
        await artifactsApi.openWindow(fallbackSessionId, filePath, fileName)
      } else if (typeof artifactsApi.reveal === 'function') {
        await artifactsApi.reveal(filePath)
      }
    } catch {
      // Ignore preview failures on detached temp paths.
    }
  }

  const handleRemoveAttachment = (att: BotGroupAttachmentDraft) => {
    updateDraftAttachments(prev => prev.filter(item => item.path !== att.path))
    if (att.kind === 'pasted-text') {
      void (window as any)?.klaus?.chat?.pastedTextRemove?.(att.path)?.catch?.(() => {})
    }
  }

  const handleRestorePastedAttachment = async (att: BotGroupAttachmentDraft) => {
    const chatApi = (window as any)?.klaus?.chat
    if (typeof chatApi?.pastedTextRead !== 'function') return
    try {
      const res = await chatApi.pastedTextRead(att.path)
      if (typeof res?.text !== 'string') {
        setComposerError(t('pasted_text_restore_error'))
        return
      }
      const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
      const control = editorControlRef.current
      handleRemoveAttachment(att)
      if (el && control) {
        const currentText = el.value ?? ''
        const start = el.selectionStart ?? currentText.length
        const end = el.selectionEnd ?? start
        el.focus()
        control.replaceRange(start, end, res.text, 'insertFromPaste')
        const nextCaret = start + res.text.length
        el.setSelectionRange(nextCaret, nextCaret)
      } else {
        updateDraftText(`${draft}${res.text}`)
      }
    } catch {
      setComposerError(t('pasted_text_restore_error'))
    }
  }

  const handleStopGroup = async () => {
    if (stoppingGroup) return
    if (sending && !isGroupRunning) {
      clearEscArm()
      stopRequestedDuringSendRef.current = true
      setStoppingGroup(true)
      return
    }
    if (!isGroupRunning) return
    clearEscArm()
    setStoppingGroup(true)
    try {
      await stopBotGroupExecution(group.id)
    } finally {
      setStoppingGroup(false)
    }
  }

  const handleContinueGroup = async () => {
    if (!continuableMessageId || continuingGroup) return
    setContinuingGroup(true)
    setComposerError(null)
    stickToBottomRef.current = true
    setShowJumpBottom(false)
    try {
      await retryBotGroupTurn(group.id, continuableMessageId)
    } catch (error: any) {
      setComposerError(
        t('bots_group_send_failed').replace('{error}', String(error?.message || error || 'Error')),
      )
    } finally {
      setContinuingGroup(false)
      requestAnimationFrame(() => editorRootRef.current?.focus())
    }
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
    await submitMessageNow()
  }

  const currentReplyModeValue = group.replyMode.kind === 'mentions'
    ? 'mentions'
    : group.replyMode.kind === 'bot' && group.members.some(m => m.botId === (group.replyMode as { kind: 'bot'; botId: string }).botId)
      ? `bot:${group.replyMode.botId}`
      : 'all'

  const replyModeDropdownItems = [
    {
      value: 'all',
      label: t('bots_group_reply_mode_short_all'),
      description: t('bots_group_reply_all_desc'),
      leading: <Icon name="exec-mode-parallel" size={14} />,
    },
    {
      value: 'mentions',
      label: t('bots_group_reply_mode_short_mentions'),
      description: t('bots_group_reply_mentions_desc'),
      leading: <Icon name="exec-mode-default" size={14} />,
    },
    ...group.memberSnapshots.map(ms => ({
      value: `bot:${ms.botId}`,
      label: t('bots_group_reply_mode_short_lead').replace('{name}', ms.name),
      description: t('bots_group_reply_lead_desc').replace('{name}', ms.name),
      leading: <BotAvatar tone={ms.tone} glyph={ms.glyph} avatarUrl={ms.avatarDataUrl} size={14} />,
    })),
  ]

  const composerPlaceholder = t('bots_group_composer_placeholder').replace('{name}', group.name)
  const hasVisibleAttachments = attachments.length > 0 || uploadingCount > 0
  const sendMode = submitState.runningSubmit
    ? 'running-submit'
    : submitState.busy
      ? 'stop'
      : submitState.continuing
        ? 'continue'
        : 'send'

  const sendButtonClassName = [
    styles.groupSendBtn,
    submitState.busy ? 'busy' : '',
    submitState.runningSubmit ? 'running-submit' : '',
    submitState.stopping ? 'stopping' : '',
    submitState.continuing ? 'continue' : '',
    submitState.continuePending ? 'continuing' : '',
    submitState.awaitingUpload ? 'awaiting-upload' : '',
    submitState.escapeArmed ? 'esc-armed' : '',
  ].filter(Boolean).join(' ')

  return (
    <div ref={stageRootRef} className={styles.groupStageRoot} data-bot-group-stage={group.id}>
      <div
        key={group.id}
        ref={setScrollNode}
        className={styles.groupMessagesScroll}
        onScroll={e => {
          const el = e.currentTarget
          const metrics = computeGroupScrollMetrics(el)
          if (!metrics.valid) return
          stickToBottomRef.current = metrics.stickToBottom
          setShowJumpBottom(metrics.showJumpBottom)
          setShowJumpTop(shouldShowScrollToTop({
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            visible: isGroupStageVisible,
          }))
        }}
      >
        <div
          ref={messagesColumnRef}
          className={styles.groupMessagesColumn}
          onLoadCapture={e => {
            if ((e.target as HTMLElement | null)?.tagName === 'IMG') {
              pinScrollToBottomIfSticking()
            }
          }}
        >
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
              <BotGroupAvatar members={group.memberSnapshots} avatarUrl={group.avatarDataUrl} size={46} />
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
              const msgQuotes = msg.quotes ?? []
              const userSpeakerLabel = botGroupQuoteText('quote_speaker_you')
              return (
                <div key={msg.id} className={styles.groupExchangeBlock} data-group-message-seq={msg.sequence}>
                  <div className={styles.groupHumanRow}>
                    <div className={styles.groupHumanStack}>
                      {msgQuotes.length > 0 && (
                        <div className={styles.groupSentQuotesList} data-group-sent-quotes="true">
                          {msgQuotes.map((q, qIdx) => (
                            <GroupSentQuoteCard key={`${msg.id}-q-${qIdx}`} quote={q} />
                          ))}
                        </div>
                      )}
                      {msgAttachments.length > 0 && (
                        <div className={`kls-attach-row ${styles.groupHumanAttachmentGrid}`}>
                          {msgAttachments.map(attPath => {
                            const fileName = basenameOfPath(attPath)
                            const isImg = IMAGE_EXT_RE.test(attPath)
                            const mediaUrl = isImg ? resolveAttachmentMediaUrl(attPath, group.members[0]?.sessionId) : ''
                            if (isImg && mediaUrl) {
                              return (
                                <img
                                  key={attPath}
                                  src={mediaUrl}
                                  alt={fileName}
                                  className={styles.groupHumanAttachmentImg}
                                  onClick={() => openImagePreview(mediaUrl, {
                                    source: {
                                      path: attPath,
                                      sessionId: group.members[0]?.sessionId,
                                      alt: fileName,
                                    },
                                  })}
                                />
                              )
                            }
                            const fileInfo = resolveFileCardBadge(fileName)
                            return (
                              <button
                                key={attPath}
                                type="button"
                                className="kls-attach-chip"
                                data-file-tone={fileInfo.tone}
                                aria-label={fileName}
                                onClick={() => void handleOpenAttachmentFile(attPath, fileName)}
                              >
                                <span className="kls-attach-chip-icon">
                                  <Icon name={fileInfo.iconName} />
                                  <span className="kls-attach-chip-ext">{fileInfo.badge}</span>
                                </span>
                                <span className="kls-attach-chip-text">
                                  <span className="kls-attach-chip-name">{fileName}</span>
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {msg.text && (
                        <div className={styles.groupHumanBubbleWrap}>
                          <div className={styles.groupHumanActionBar}>
                            <button
                              type="button"
                              className={styles.groupTurnActionBtn}
                              data-group-human-quote={msg.id}
                              onClick={() => appendDraftQuote({
                                speakerName: userSpeakerLabel,
                                speakerKind: 'user',
                                text: msg.text.slice(0, BOT_GROUP_QUOTE_MAX_CHARS),
                                messageId: msg.id,
                              })}
                            >
                              <Icon name="quoted-text" size={12} />
                              <span>{botGroupQuoteText('quote_btn')}</span>
                            </button>
                          </div>
                          <div
                            className={styles.groupHumanBubble}
                            data-bot-group-quotable="true"
                            data-quote-speaker-name={userSpeakerLabel}
                            data-quote-speaker-kind="user"
                            data-quote-message-id={msg.id}
                          >
                            {msg.text}
                          </div>
                        </div>
                      )}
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
                          fallbackSessionId={group.members.find(m => m.botId === turn.botId)?.sessionId || group.members[0]?.sessionId}
                          onMentionBot={insertMemberChipMention}
                          onQuoteTurn={appendDraftQuote}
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

      {scrollEl && isGroupStageVisible ? (
        <QuoteSelectionToolbar
          container={scrollEl}
          surface="custom"
          quotableSelector={BOT_GROUP_QUOTABLE_SELECTOR}
          strictSingleQuotable
          hideSecondaryActions
          addToChatLabel={botGroupQuoteText('quote_add_to_chat')}
          onAddToChat={handleSelectionAddToChat}
        />
      ) : null}

      <div className={styles.groupComposerWrap}>
        <button
          type="button"
          className={`${styles.groupScrollBottomBtn}${showJumpBottom ? ` ${styles.groupScrollBottomBtnVisible}` : ''}`}
          aria-label={t('bots_group_scroll_bottom')}
          data-generating={isGroupRunning ? '' : undefined}
          onClick={() => {
            stickToBottomRef.current = true
            setShowJumpBottom(false)
            if (scrollRef.current) {
              scrollRef.current.scrollTop = scrollRef.current.scrollHeight
            }
          }}
        >
          <Icon name="chat-scroll-to-bottom" size={14} />
          <Icon name="chat-scroll-to-bottom-spin" size={14} />
        </button>

        <button
          type="button"
          className={`${styles.groupScrollTopBtn}${showJumpTop ? ` ${styles.groupScrollTopBtnVisible}` : ''}`}
          aria-hidden={showJumpTop ? 'false' : 'true'}
          tabIndex={showJumpTop ? 0 : -1}
          aria-label={(() => { ensureTranscriptReadingMessages(); return t('scroll_to_top') })()}
          onClick={() => {
            stickToBottomRef.current = false
            const el = scrollRef.current
            if (!el) return
            const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
            if (reduced || typeof el.scrollTo !== 'function') el.scrollTop = 0
            else el.scrollTo({ top: 0, behavior: 'smooth' })
          }}
        >
          <Icon name="up" size={14} />
        </button>

        <div className={styles.groupComposerInner}>
          <GroupApprovalDock group={group} />

          {composerError && (
            <div className={styles.groupComposerErrorBanner} role="alert">
              <span>{composerError}</span>
              <button
                type="button"
                className={styles.groupComposerErrorDismiss}
                aria-label={t('bots_group_remove_attachment')}
                onClick={() => setComposerError(null)}
              >
                ×
              </button>
            </div>
          )}

          {mentionOptions.length > 0 && (
            <div className={styles.groupMentionPopover} role="listbox" data-bot-group-mention-menu="true">
              {mentionOptions.map((opt, idx) => (
                <button
                  key={opt.key}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  className={`${styles.groupMentionItem}${idx === mentionIndex ? ` ${styles.groupMentionItemActive}` : ''}`}
                  onMouseEnter={() => setMentionIndex(idx)}
                  onMouseDown={e => {
                    e.preventDefault()
                    applyMentionSelection(opt)
                  }}
                >
                  {opt.isEveryone ? (
                    <BotGroupAvatar members={group.memberSnapshots} avatarUrl={group.avatarDataUrl} size={20} />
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
            data-voice-surface="bot-group"
            data-bot-group-composer-card={group.id}
            onDragOver={e => {
              const types = Array.from(e.dataTransfer?.types || [])
              if (types.includes('Files') || types.includes('text/uri-list') || types.some(type => type.toLowerCase().startsWith('image/'))) {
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
              hideGlobalDropOverlay()
              const rawFiles = Array.from(e.dataTransfer?.files || [])
              const items = Array.from(e.dataTransfer?.items || []).filter(item => item.kind === 'file')
              const hasDirectory = items.some(item => {
                const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.()
                return Boolean(entry?.isDirectory)
              })
              const hasZeroByte = rawFiles.some(file => file.size === 0)
              if (rawFiles.length > 0 && !hasDirectory && !hasZeroByte) {
                e.preventDefault()
                e.stopPropagation()
                void uploadFiles(rawFiles)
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

            {draftQuotes.length > 0 && (
              <div className={styles.groupComposerQuotes} data-group-composer-quotes="true">
                {draftQuotes.map((q, idx) => {
                  const speakerLabel = q.speakerKind === 'user'
                    ? (q.speakerName && q.speakerName !== 'Owner' ? q.speakerName : botGroupQuoteText('quote_speaker_you'))
                    : q.speakerName
                  return (
                    <div
                      key={`${q.messageId ?? 'm'}-${q.turnId ?? 't'}-${idx}`}
                      className={styles.groupComposerQuotePill}
                      data-group-draft-quote-index={idx}
                      data-quote-speaker-kind={q.speakerKind}
                    >
                      <span className={styles.groupComposerQuoteIcon} aria-hidden="true">
                        <Icon name="quoted-text" size={13} />
                      </span>
                      <span className={styles.groupComposerQuoteSpeaker}>{speakerLabel}</span>
                      <span className={styles.groupComposerQuotePreview}>{quoteSingleLinePreview(q.text)}</span>
                      <button
                        type="button"
                        className={styles.groupComposerQuoteRemove}
                        data-group-draft-quote-remove={idx}
                        aria-label={botGroupQuoteText('quote_remove_aria')}
                        onMouseDown={e => e.preventDefault()}
                        onClick={e => {
                          e.stopPropagation()
                          removeDraftQuote(idx)
                        }}
                      >
                        <Icon name="workdir-clear" size={12} />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            {hasVisibleAttachments && (
              <div className={`kls-attach-row ${styles.groupComposerAttachments}`}>
                {attachments.map(att => {
                  if (att.kind === 'pasted-text') {
                    const title = att.pastedPreview || t('pasted_text_identity')
                    const restorable = !Number.isFinite(att.characterCount) || (att.characterCount ?? 0) <= PASTE_RESTORE_CHAR_LIMIT
                    return (
                      <div key={att.path} className="kls-paste-card" data-paste-path={att.path}>
                        <button
                          className="kls-paste-card-open"
                          type="button"
                          aria-label={title}
                          onClick={() => void handleOpenAttachmentFile(att.path, att.name)}
                        />
                        <span className="kls-paste-card-icon">
                          <Icon name="pasted-text" />
                          <span className="kls-attach-chip-ext">TXT</span>
                        </span>
                        <span className="kls-paste-card-text">
                          <span className="kls-paste-card-title">{title}</span>
                          {restorable ? (
                            <button
                              className="kls-paste-card-restore"
                              type="button"
                              onClick={event => {
                                event.stopPropagation()
                                void handleRestorePastedAttachment(att)
                              }}
                            >
                              {t('pasted_text_show_in_field')}
                              <Icon name="arrow-up-right" />
                            </button>
                          ) : (
                            <span className="kls-paste-card-subtitle">{t('pasted_text_identity')}</span>
                          )}
                        </span>
                        <button
                          className="kls-paste-card-remove"
                          type="button"
                          aria-label={t('pasted_text_remove_aria')}
                          onClick={event => {
                            event.stopPropagation()
                            handleRemoveAttachment(att)
                          }}
                        >
                          <Icon name="workdir-clear" />
                        </button>
                      </div>
                    )
                  }

                  const removeBtn = (
                    <button
                      type="button"
                      className="kls-attach-remove"
                      aria-label={t('bots_group_remove_attachment')}
                      onClick={event => {
                        event.stopPropagation()
                        handleRemoveAttachment(att)
                      }}
                    >
                      &times;
                    </button>
                  )

                  if (att.isImage && att.previewUrl) {
                    return (
                      <div key={att.path} className="kls-attach-item kls-attach-thumb">
                        <img
                          src={att.previewUrl}
                          alt={att.name}
                          onClick={() => openImagePreview(att.previewUrl!, {
                            source: {
                              path: att.path,
                              alt: att.name,
                            },
                          })}
                        />
                        {removeBtn}
                      </div>
                    )
                  }

                  const fileInfo = resolveFileCardBadge(att.name, att.mime)
                  const meta = formatAttachmentBytes(att.size)
                  return (
                    <div key={att.path} className="kls-attach-item">
                      <button
                        type="button"
                        className="kls-attach-chip"
                        data-file-tone={fileInfo.tone}
                        aria-label={att.name}
                        onClick={() => void handleOpenAttachmentFile(att.path, att.name)}
                      >
                        <span className="kls-attach-chip-icon">
                          <Icon name={fileInfo.iconName} />
                          <span className="kls-attach-chip-ext">{fileInfo.badge}</span>
                        </span>
                        <span className="kls-attach-chip-text">
                          <span className="kls-attach-chip-name">{att.name}</span>
                          {meta ? <span className="kls-attach-chip-meta">{meta}</span> : null}
                        </span>
                      </button>
                      {removeBtn}
                    </div>
                  )
                })}
                {uploadingCount > 0 && (
                  <div className="kls-attach-item kls-attach-thumb is-uploading" aria-hidden="true">
                    <span className="attach-spinner" />
                  </div>
                )}
              </div>
            )}

            <div data-voice-live="" hidden>
              <span className="voice-live-dot" aria-hidden="true" />
              <span data-voice-live-text="" />
              <span data-voice-live-timer="">0:00</span>
            </div>

            <div className={styles.groupInputLine}>
              <div
                ref={editorRootRef}
                contentEditable
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                data-bot-group-composer-input="1"
                data-placeholder={composerPlaceholder}
                aria-placeholder={composerPlaceholder}
                className={styles.groupComposerEditor}
                onKeyDownCapture={e => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || editorControlRef.current?.composing) return
                  if (mentionOptions.length > 0) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      e.stopPropagation()
                      setMentionIndex(i => (i + 1) % mentionOptions.length)
                      return
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      e.stopPropagation()
                      setMentionIndex(i => (i - 1 + mentionOptions.length) % mentionOptions.length)
                      return
                    }
                    if (e.key === 'Enter' || e.key === 'Tab') {
                      const picked = mentionOptions[mentionIndex] ?? mentionOptions[0]
                      if (picked) {
                        e.preventDefault()
                        e.stopPropagation()
                        applyMentionSelection(picked)
                      }
                      return
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setMentionTrigger(null)
                    }
                  }
                }}
                onKeyDown={e => {
                  const native = e.nativeEvent
                  if (composerKeyWasHandled(native) || native.isComposing || native.keyCode === 229 || editorControlRef.current?.composing) {
                    return
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    if (waitingForUpload) {
                      setWaitingForUpload(false)
                      return
                    }
                    if ((isGroupRunning || sending) && !stoppingGroup) {
                      if (escArmed) {
                        if (!e.repeat) void handleStopGroup()
                      } else {
                        armEscStop()
                      }
                      return
                    }
                    editorRootRef.current?.blur()
                    return
                  }
                  if (e.key === 'Enter' && e.shiftKey) {
                    e.preventDefault()
                    const el = editorRootRef.current as unknown as HTMLTextAreaElement | null
                    const control = editorControlRef.current
                    if (el && control) {
                      const start = el.selectionStart ?? (el.value?.length ?? 0)
                      const end = el.selectionEnd ?? start
                      control.replaceRange(start, end, '\n', 'insertLineBreak')
                    }
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                    e.preventDefault()
                    if (submitState.busy && stoppingGroup) return
                    if (submitState.continuing) {
                      void handleContinueGroup()
                      return
                    }
                    void handleSubmit()
                  }
                }}
              />
              <div
                className={styles.groupComposerPlaceholder}
                aria-hidden="true"
                hidden={draft.length > 0 || isComposing}
              >
                {composerPlaceholder}
              </div>
            </div>

            <div className={styles.groupComposerFooter}>
              <div className={styles.groupComposerLeftControls}>
                <button
                  type="button"
                  className={styles.groupPlusBtn}
                  aria-label={t('composer_add_photos_files')}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="composer-plus" size={16} />
                </button>

                <DropdownSelect
                  flat
                  triggerId={`group-composer-reply-mode-${group.id}`}
                  className={styles.groupReplyModeSelect}
                  align="start"
                  value={currentReplyModeValue}
                  ariaLabel={t('bots_group_reply_mode_label')}
                  items={replyModeDropdownItems}
                  onChange={handleReplyModeSelect}
                />
              </div>

              <div className={styles.groupComposerActions}>
                <button
                  ref={voiceBtnRef}
                  type="button"
                  className={styles.groupVoiceBtn}
                  data-voice-state="idle"
                  aria-label={t('voice_input_start')}
                >
                  <Icon name="voice-mic" />
                  <Icon name="voice-stop" />
                  <Icon name="voice-busy" />
                </button>

                <button
                  ref={sendBtnRef}
                  type="button"
                  className={sendButtonClassName}
                  disabled={submitState.disabled}
                  aria-label={t(submitState.label)}
                  data-group-send-mode={sendMode}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => {
                    if (submitState.busy) {
                      if (submitState.runningSubmit) {
                        void handleSubmit()
                      } else {
                        void handleStopGroup()
                      }
                    } else if (submitState.continuing) {
                      void handleContinueGroup()
                    } else {
                      void handleSubmit()
                    }
                  }}
                >
                  <Icon name="send-arrow" />
                  <Icon name="send-stop" />
                  <Icon name="send-stopping" />
                  <Icon name="send-continue" />
                  <span className="send-esc-hint" aria-hidden="true">Esc</span>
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
