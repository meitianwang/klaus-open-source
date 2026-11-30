import { Component, type ErrorInfo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { DropdownSelect } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { renderMarkdownHtml } from '../../chat/markdown'
import { useT } from '../../i18n'
import {
  BOT_GROUP_MEMBER_MIN,
  formatDefaultBotGroupName,
  type BotGroupMessage,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotGroupTurnRecord,
} from '../../../../shared/bots'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import {
  createBotGroupAndOpen,
  findBotById,
  jumpFromBotToSession,
  loadBotGroupRoom,
  openBotCreateView,
  returnFromBotsCreateOverlay,
  sendBotGroupMessage,
  stopBotGroupExecution,
  useBotsState,
} from './store'
import styles from './bots.module.css'

function currentLocaleKind(): 'zh' | 'en' {
  return (window as any).currentLang === 'en' ? 'en' : 'zh'
}

const DIRECTIVE_STRIP_RE = /^::created-thread\{\s*threadId="[^"]+"\s*\}[ \t]*$/gm

function stripThreadDirectives(raw: string): string {
  return (raw || '').replace(DIRECTIVE_STRIP_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

export function BotGroupCreateView() {
  const t = useT()
  const snap = useBotsState()
  const isZh = currentLocaleKind() === 'zh'

  const [selectedBotIds, setSelectedBotIds] = useState<string[]>(() =>
    snap.bots.slice(0, Math.min(3, snap.bots.length)).map(b => b.id),
  )
  const [name, setName] = useState('')
  const [replyModeKind, setReplyModeKind] = useState<'all' | 'mentions' | 'bot'>('all')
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

  const handleSubmit = async () => {
    if (submitting || selectedBotIds.length < BOT_GROUP_MEMBER_MIN) return
    setSubmitting(true)
    try {
      const replyMode: BotGroupReplyMode = replyModeKind === 'mentions'
        ? { kind: 'mentions' }
        : replyModeKind === 'bot' && selectedBotIds.includes(leadBotId)
          ? { kind: 'bot', botId: leadBotId }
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
    <div className={`${styles.page} ${styles.pageNoSubheader}`}>
      <div className={styles.pageHead}>
        <div className={styles.groupCreateHeroRow}>
          <BotGroupAvatar members={selectedBots} size={40} />
          <div>
            <h1 className={styles.pageTitle}>{t('bots_group_create_title')}</h1>
            <p className={styles.pageSubtitle}>{t('bots_group_create_subtitle')}</p>
          </div>
        </div>
      </div>

      {snap.bots.length < BOT_GROUP_MEMBER_MIN ? (
        <div className={styles.formCard}>
          <p className={styles.groupNeedTwoNotice}>{t('bots_group_need_two_bots')}</p>
          <div className={styles.formActions}>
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
        </div>
      ) : (
        <div className={styles.formCard}>
          <div className={styles.field}>
            <div className={styles.fieldHeadBetween}>
              <span className={styles.label}>{t('bots_group_members_label')}</span>
              <span className={styles.panelMetaTime}>
                {t('bots_group_members_selected').replace('{count}', String(selectedBotIds.length))}
              </span>
            </div>
            <div className={styles.groupMemberPickerGrid}>
              {snap.bots.map(bot => {
                const checked = selectedBotIds.includes(bot.id)
                return (
                  <button
                    key={bot.id}
                    type="button"
                    aria-pressed={checked}
                    className={`${styles.groupMemberOption}${checked ? ` ${styles.groupMemberOptionActive}` : ''}`}
                    onClick={() => toggleMember(bot.id)}
                  >
                    <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={26} />
                    <span className={styles.groupMemberOptionText}>
                      <span className={styles.groupMemberOptionName}>{bot.name}</span>
                      {bot.description && (
                        <span className={styles.groupMemberOptionDesc}>{bot.description}</span>
                      )}
                    </span>
                    <span className={`${styles.groupCheckDot}${checked ? ` ${styles.groupCheckDotOn}` : ''}`} aria-hidden="true">
                      {checked ? '✓' : ''}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className={styles.field}>
            <label className={styles.label}>{t('bots_group_name_label')}</label>
            <input
              type="text"
              className={styles.input}
              value={name}
              placeholder={defaultNamePreview || t('bots_group_name_placeholder')}
              onChange={e => setName(e.target.value)}
            />
          </div>

          <div className={styles.field}>
            <span className={styles.label}>{t('bots_group_reply_mode_label')}</span>
            <div className={styles.groupRoutingStack}>
              <button
                type="button"
                className={`${styles.autonomyOption}${replyModeKind === 'all' ? ` ${styles.autonomyOptionActive}` : ''}`}
                onClick={() => setReplyModeKind('all')}
              >
                <span className={styles.autonomyTitle}>{t('bots_group_reply_all')}</span>
                <span className={styles.autonomyDesc}>{t('bots_group_reply_all_desc')}</span>
              </button>

              <button
                type="button"
                className={`${styles.autonomyOption}${replyModeKind === 'mentions' ? ` ${styles.autonomyOptionActive}` : ''}`}
                onClick={() => setReplyModeKind('mentions')}
              >
                <span className={styles.autonomyTitle}>{t('bots_group_reply_mentions')}</span>
                <span className={styles.autonomyDesc}>{t('bots_group_reply_mentions_desc')}</span>
              </button>

              {selectedBots.length > 0 && (
                <div className={`${styles.autonomyOption}${replyModeKind === 'bot' ? ` ${styles.autonomyOptionActive}` : ''}`}>
                  <div
                    role="button"
                    tabIndex={0}
                    className={styles.groupLeadOptionHead}
                    onClick={() => setReplyModeKind('bot')}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setReplyModeKind('bot')
                      }
                    }}
                  >
                    <span className={styles.autonomyTitle}>
                      {t('bots_group_reply_lead').replace(
                        '{name}',
                        selectedBots.find(b => b.id === leadBotId)?.name ?? selectedBots[0]!.name,
                      )}
                    </span>
                    <DropdownSelect
                      size="xs"
                      align="end"
                      value={selectedBotIds.includes(leadBotId) ? leadBotId : selectedBots[0]!.id}
                      ariaLabel={t('bots_group_reply_mode_label')}
                      items={selectedBots.map(b => ({
                        value: b.id,
                        label: b.name,
                        leading: <BotAvatar tone={b.tone} glyph={b.glyph} avatarUrl={b.avatarDataUrl} size={14} />,
                      }))}
                      onChange={val => {
                        setLeadBotId(val)
                        setReplyModeKind('bot')
                      }}
                    />
                  </div>
                  <span className={styles.autonomyDesc}>
                    {t('bots_group_reply_lead_desc').replace(
                      '{name}',
                      selectedBots.find(b => b.id === leadBotId)?.name ?? selectedBots[0]!.name,
                    )}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className={styles.formActions}>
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
        </div>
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

function GroupMemberTurnBubble({
  groupId,
  turn,
}: {
  groupId: string
  turn: BotGroupTurnRecord
}) {
  const t = useT()
  const liveBot = findBotById(turn.botId)
  const cleanedText = stripThreadDirectives(turn.text)
  const html = useMemo(
    () => (cleanedText ? renderMarkdownHtml(cleanedText, turn.sessionId || `group-${groupId}`) : ''),
    [cleanedText, turn.sessionId, groupId],
  )

  if (turn.status === 'passed') return null

  return (
    <div className={styles.groupTurnRow} data-group-turn-id={turn.turnId} data-group-bot-id={turn.botId}>
      <div className={styles.groupTurnAvatarCol}>
        <BotAvatar
          tone={liveBot?.tone ?? turn.botTone}
          glyph={liveBot?.glyph ?? turn.botGlyph}
          avatarUrl={liveBot?.avatarDataUrl}
          size={26}
        />
      </div>
      <div className={styles.groupTurnBodyCol}>
        <div className={styles.groupTurnHeader}>
          <span className={styles.groupTurnSpeaker}>{turn.botName}</span>
          {turn.handoffFromBotName && (
            <span className={styles.groupTurnHandoffBadge}>
              {t('bots_group_turn_handoff').replace('{name}', turn.handoffFromBotName)}
            </span>
          )}
          {turn.status === 'streaming' && (
            <button
              type="button"
              className={styles.groupTurnStopMini}
              onClick={() => void stopBotGroupExecution(groupId, turn.botId)}
            >
              {t('bots_group_stop')}
            </button>
          )}
        </div>

        {html ? (
          <div
            className={`md ${styles.groupTurnMarkdown}`}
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
        {turn.status === 'error' && turn.error && (
          <div className={styles.groupTurnErrorNote}>{turn.error}</div>
        )}

        {turn.createdThreadIds.length > 0 && (
          <div className={styles.groupTurnCardsStack}>
            {turn.createdThreadIds.map(tid => (
              <GroupDispatchedThreadCard key={tid} threadId={tid} botId={turn.botId} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

interface MentionOption {
  key: string
  insertToken: string
  label: string
  desc: string
  tone?: BotGroupSummary['memberSnapshots'][number]['tone']
  glyph?: BotGroupSummary['memberSnapshots'][number]['glyph']
  avatarDataUrl?: string | null
  isEveryone?: boolean
}

function detectActiveMentionQuery(value: string, selectionStart: number): { start: number; query: string } | null {
  const before = value.slice(0, selectionStart)
  const atIdx = Math.max(before.lastIndexOf('@'), before.lastIndexOf('＠'))
  if (atIdx < 0) return null
  if (atIdx > 0 && /[\p{L}\p{N}_-]/u.test(before[atIdx - 1]!)) return null
  const query = before.slice(atIdx + 1)
  if (/[\n\r`]/.test(query) || query.length > 32) return null
  return { start: atIdx, query }
}

function BotGroupRoomStageBody() {
  const t = useT()
  const snap = useBotsState()
  const group = snap.groups.find(g => g.id === snap.activeGroupId) ?? null
  const room = group ? snap.roomsByGroupId[group.id] : undefined

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [mentionTrigger, setMentionTrigger] = useState<{ start: number; query: string } | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const stickToBottomRef = useRef(true)

  const messages: BotGroupMessage[] = room?.messages ?? []
  const isGroupRunning = useMemo(() => {
    if (!group) return false
    if (group.workingBotIds.length > 0) return true
    return messages.some(m => m.turns.some(turn => turn.status === 'queued' || turn.status === 'streaming'))
  }, [group, messages])

  useEffect(() => {
    setDraft('')
    setMentionTrigger(null)
    stickToBottomRef.current = true
  }, [group?.id])

  const lastActivityDigest = useMemo(() => {
    const last = messages[messages.length - 1]
    if (!last) return '0'
    const turnSig = last.turns.map(tr => `${tr.turnId}:${tr.status}:${tr.text.length}:${tr.createdThreadIds.length}`).join('|')
    return `${messages.length}:${last.id}:${turnSig}`
  }, [messages])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [lastActivityDigest, group?.id])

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
      || (opt.isEveryone && ('everyone'.includes(q) || 'all'.includes(q) || '所有人'.includes(q))),
    )
  }, [group, mentionTrigger, t])

  if (snap.railSection !== 'bots' || snap.subMode !== 'group' || !group) {
    return null
  }

  const applyMentionSelection = (opt: MentionOption) => {
    const input = textareaRef.current
    if (!mentionTrigger) return
    const caret = input?.selectionStart ?? draft.length
    const nextValue = `${draft.slice(0, mentionTrigger.start)}${opt.insertToken}${draft.slice(caret)}`
    const nextCaret = mentionTrigger.start + opt.insertToken.length
    setDraft(nextValue)
    setMentionTrigger(null)
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus()
        textareaRef.current.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  const insertMemberChipMention = (memberName: string) => {
    const prefix = draft && !draft.endsWith(' ') ? `${draft} @${memberName} ` : `${draft}@${memberName} `
    setDraft(prefix)
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
  }

  const handleSubmit = async () => {
    const trimmed = draft.trim()
    if (!trimmed || sending) return
    setSending(true)
    setDraft('')
    setMentionTrigger(null)
    stickToBottomRef.current = true
    try {
      await sendBotGroupMessage({
        groupId: group.id,
        text: trimmed,
      })
    } finally {
      setSending(false)
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  return (
    <div className={styles.groupStageRoot} data-bot-group-stage={group.id}>
      <div
        ref={scrollRef}
        className={styles.groupMessagesScroll}
        onScroll={e => {
          const el = e.currentTarget
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72
        }}
      >
        <div className={styles.groupMessagesColumn}>
          {room?.hasEarlier && messages[0] && (
            <div className={styles.groupLoadEarlierWrap}>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => void loadBotGroupRoom(group.id, { beforeSequence: messages[0]!.sequence })}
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
              return (
                <div key={msg.id} className={styles.groupExchangeBlock} data-group-message-seq={msg.sequence}>
                  <div className={styles.groupHumanRow}>
                    <div className={styles.groupHumanBubble}>{msg.text}</div>
                  </div>
                  {visibleTurns.length > 0 && (
                    <div className={styles.groupTurnsStack}>
                      {visibleTurns.map(turn => (
                        <GroupMemberTurnBubble key={turn.turnId} groupId={group.id} turn={turn} />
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

      <div className={styles.groupComposerWrap}>
        <div className={styles.groupComposerInner}>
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
                    <BotAvatar tone={opt.tone} glyph={opt.glyph} avatarUrl={opt.avatarDataUrl} size={20} />
                  )}
                  <span className={styles.groupMentionName}>{opt.label}</span>
                  {opt.desc && <span className={styles.groupMentionDesc}>{opt.desc}</span>}
                </button>
              ))}
            </div>
          )}

          <div className={styles.groupComposerBox}>
            <textarea
              ref={textareaRef}
              rows={1}
              className={styles.groupComposerTextarea}
              value={draft}
              placeholder={t('bots_group_composer_placeholder').replace('{name}', group.name)}
              onChange={e => {
                const val = e.target.value
                const caret = e.target.selectionStart ?? val.length
                setDraft(val)
                const trig = detectActiveMentionQuery(val, caret)
                setMentionTrigger(trig)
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
              <div className={styles.groupComposerMembersHint}>
                {group.memberSnapshots.map(m => (
                  <button
                    key={m.botId}
                    type="button"
                    className={styles.groupQuickAtBtn}
                    onClick={() => insertMemberChipMention(m.name)}
                  >
                    @{m.name}
                  </button>
                ))}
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
                  disabled={!draft.trim() || sending}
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
