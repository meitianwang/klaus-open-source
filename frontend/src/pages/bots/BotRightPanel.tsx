import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  listPendingPromptsForSessions,
  subscribeSessionApprovalPrompts,
  type SessionPendingPromptItem,
} from '../../chat/approval-prompts-bridge'
import { inspectMemoryIndexBudget } from '../../../../contracts/memory-index-budget'
import { AsyncButtonContent, useAsyncFlag, useAsyncKeySet } from '../../components/AsyncAction'
import { DropdownSelect } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import '../../i18n/memory-index-budget-messages'
import { MemoryIndexBudgetBanner } from '../memory/MemoryIndexBudgetBanner'
import {
  BOT_GROUP_MEMBER_MIN,
  BOT_LOOK_AROUND_CADENCES,
  BOT_TIDY_UP_CADENCES,
  DEFAULT_BOT_LOOK_AROUND,
  DEFAULT_BOT_NOTIFICATION_POLICY,
  DEFAULT_BOT_TIDY_UP,
  isRemoteWorkerHostId,
  normalizeBotNotificationPolicy,
  parseWorkerSessionKey,
  stripBotOptionRecommendedSuffix,
  type BotActivitySnapshot,
  type BotAutonomy,
  type BotDetail,
  type BotGlyph,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotGroupUpdateInput,
  type BotItem,
  type BotItemOption,
  type BotItemStatus,
  type BotLookAroundCadence,
  type BotMemorySnapshot,
  type BotNotificationPolicy,
  type BotStandingRulesConfig,
  type BotTidyUpCadence,
  type BotTone,
  type BotUpdateInput,
  type BotUpNextSnapshot,
} from '../../../../shared/bots'
import { BotAppearancePicker, BotGroupAvatarPicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import { BotNotificationPolicySection } from './BotNotificationPolicySection'
import {
  BotWorkerModelPicker,
  parseBotWorkerModelDraft,
  resolveBotWorkerModelDraft,
  type BotWorkerModelDraft,
} from './BotWorkerModelPicker'
import { FieldInfoButton } from './FieldInfoButton'
import { BotFollowupChecksSection } from './BotFollowupChecksSection'
import { BotProactiveWatchSection } from './BotProactiveWatchSection'
import { BotStandingRulesEditor } from './BotStandingRulesEditor'
import {
  changeNeedsYouCustomInput,
  focusNeedsYouCustomInput,
  initialNeedsYouDecisionDraft,
  initialNeedsYouSelectedOptionIndices,
  resolveNeedsYouDecisionSubmission,
  selectNeedsYouOption,
  type NeedsYouDecisionDraft,
  type NeedsYouDecisionOption,
} from './needs-you-decision-state'
import {
  acceptBotSuggestion,
  activeNeedsYouItems,
  computeBotMetrics,
  confirmAndDeleteBot,
  confirmAndDissolveBotGroup,
  deleteBotItem,
  dismissBotManualLookFeedback,
  dismissBotSuggestion,
  findBotByHomeSessionId,
  findBotById,
  findBotGroupById,
  findLinkedItemForDispatchedSession,
  jumpFromBotToSession,
  markBotUpNextSeen,
  notifyBotActionErrorOnce,
  refreshBotActivity,
  replyToBotNeedsYouItem,
  formatBotUserFacingError,
  resolveDispatchedSessionDisplayStatus,
  resolveNeedsYouQuickAction,
  respondToLiveWorkerAskPrompt,
  stopBotGroupExecution,
  stopBotLookRun,
  stopBotMemoryTidyRun,
  triggerBotLookNow,
  triggerBotMemoryTidyNow,
  updateBotGroupProfile,
  updateBotProfile,
  upsertBotItem,
  useBotsState,
  type BotDispatchedSessionInfo,
} from './store'
import styles from './bots.module.css'

function currentLocaleKind(): 'zh' | 'en' {
  return (window as any).currentLang === 'en' ? 'en' : 'zh'
}

function formatRelativeShort(ts: number, locale: 'zh' | 'en'): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return locale === 'zh' ? '刚刚' : 'now'
  const min = Math.floor(diffSec / 60)
  if (min < 60) return locale === 'zh' ? `${min}分钟前` : `${min}m`
  const hr = Math.floor(min / 60)
  if (hr < 24) return locale === 'zh' ? `${hr}小时前` : `${hr}h`
  const day = Math.floor(hr / 24)
  return locale === 'zh' ? `${day}天前` : `${day}d`
}

function formatSlotTime(ts: number | null | undefined, locale: 'zh' | 'en'): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const now = new Date()
  const p2 = (n: number) => String(n).padStart(2, '0')
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`
  if (
    d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate()
  ) {
    return hm
  }
  return locale === 'zh'
    ? `${d.getMonth() + 1}/${d.getDate()} ${hm}`
    : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`
}

function openBotFileInWorkspace(bot: BotDetail, filename: string): void {
  if (!bot.botDir) return
  const sep = bot.botDir.includes('\\') ? '\\' : '/'
  const fullPath = `${bot.botDir.replace(/[\\/]+$/, '')}${sep}${filename}`
  ;(window as any).klausOpenBotWorkspaceFile?.(fullPath)
}

function BotPanelHeader({
  bot,
  working,
}: {
  bot: BotDetail
  working: boolean
}) {
  const t = useT()
  const [togglingPause, setTogglingPause] = useState(false)

  const statusLabel = bot.paused
    ? t('bots_panel_status_paused')
    : working
      ? t('bots_panel_status_active')
      : t('bots_panel_status_standby')
  const statusCls = bot.paused
    ? styles.panelStatusPaused
    : working
      ? styles.panelStatusActive
      : styles.panelStatusStandby

  const handleTogglePause = async () => {
    if (togglingPause) return
    setTogglingPause(true)
    try {
      await updateBotProfile({ id: bot.id, paused: !bot.paused })
    } catch (error) {
      notifyBotPanelActionError(error)
    } finally {
      setTogglingPause(false)
    }
  }

  return (
    <div className={styles.panelStickyHeader}>
      <div className={styles.panelHeaderLeft}>
        <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={22} />
        <span className={styles.panelBotName}>{bot.name}</span>
        <span className={`${styles.panelStatusBadge} ${statusCls}`}>{statusLabel}</span>
      </div>

      <div className={styles.panelHeaderActions}>
        <button
          type="button"
          className={`${styles.panelGhostBtn}${bot.paused ? ` ${styles.panelResumeHighlight}` : ''}`}
          aria-busy={togglingPause || undefined}
          disabled={togglingPause}
          onClick={() => void handleTogglePause()}
        >
          <Icon name={bot.paused ? 'cron-toggle-play' : 'cron-toggle-pause'} size={14} />
          <span>{bot.paused ? t('bots_panel_resume') : t('bots_panel_pause')}</span>
        </button>
      </div>
    </div>
  )
}

function BotGroupPanelHeader({
  group,
  running,
}: {
  group: BotGroupSummary
  running: boolean
}) {
  const t = useT()
  const { busy: stopping, run: runStop } = useAsyncFlag()

  return (
    <div className={styles.panelStickyHeader}>
      <div className={styles.panelHeaderLeft}>
        <BotGroupAvatar members={group.memberSnapshots} avatarUrl={group.avatarDataUrl} size={22} />
        <span className={styles.panelBotName}>{group.name}</span>
        <span className={`${styles.panelStatusBadge} ${running ? styles.panelStatusActive : styles.panelStatusStandby}`}>
          {running
            ? t('bots_panel_status_active')
            : t('bots_group_member_count').replace('{count}', String(group.members.length))}
        </span>
      </div>
      {running && (
        <div className={styles.panelHeaderActions}>
          <button
            type="button"
            className={styles.panelGhostBtn}
            aria-busy={stopping || undefined}
            disabled={stopping}
            onClick={() => void runStop(() => stopBotGroupExecution(group.id), { onError: notifyBotPanelActionError })}
          >
            <AsyncButtonContent busy={stopping} busyLabel={t('bots_group_stopping')}>
              <span>{t('bots_group_stop')}</span>
            </AsyncButtonContent>
          </button>
        </div>
      )}
    </div>
  )
}

function cadenceLabelKey(every: BotLookAroundCadence): string {
  switch (every) {
    case 'every-2h': return 'bots_look_cadence_every_2h'
    case 'twice-daily': return 'bots_look_cadence_twice_daily'
    case 'mornings': return 'bots_look_cadence_mornings'
    case 'every-4h':
    default:
      return 'bots_look_cadence_every_4h'
  }
}

function tidyCadenceLabelKey(every: BotTidyUpCadence): string {
  return every === 'week' ? 'bots_tidy_cadence_week' : 'bots_tidy_cadence_night'
}

export function summarizeBotTidyUpError(
  rawError: string | null | undefined,
  t: (key: string) => string,
): string | null {
  if (typeof rawError !== 'string') return null
  const withoutStack = rawError.split(/\r?\n\s*at\s+/)[0] ?? ''
  const compact = withoutStack.replace(/\s+/g, ' ').trim()
  if (!compact) return null

  if (/truncated before closing END/i.test(compact)) {
    return t('bots_tidy_error_truncated')
  }
  if (/returned an empty reply/i.test(compact)) {
    return t('bots_tidy_error_empty_reply')
  }
  if (/missing BEGIN MEMORY\.md|did not include a valid BEGIN MEMORY\.md block/i.test(compact)) {
    return t('bots_tidy_error_invalid_format')
  }
  if (/dropped too many existing memory lines/i.test(compact)) {
    return t('bots_tidy_error_dropped_lines')
  }
  if (/emptied non-empty MEMORY\.md/i.test(compact)) {
    return t('bots_tidy_error_emptied')
  }
  if (/exceeds MEMORY\.md line limit/i.test(compact)) {
    return t('bots_tidy_error_line_limit')
  }
  if (/exceeds MEMORY\.md (?:size|budget)/i.test(compact)) {
    return t('bots_tidy_error_size_limit')
  }
  if (/memory tidy-up timed out|\btimed out\b/i.test(compact)) {
    return t('bots_tidy_error_timeout')
  }
  if (/Application restarted during memory tidy-up/i.test(compact)) {
    return t('bots_tidy_error_restarted')
  }

  const friendly = (formatBotUserFacingError(compact).split(/\r?\n\s*at\s+/)[0] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!friendly) return null
  return friendly.length > 140 ? `${friendly.slice(0, 139)}…` : friendly
}

function summarizeSoulPreview(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  let headingFallback = ''
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (/^#+\s+/.test(trimmed)) {
      if (!headingFallback) headingFallback = trimmed.replace(/^#+\s+/, '').trim()
      continue
    }
    const clean = trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, '').replace(/^>\s+/, '').trim()
    if (clean) return clean
  }
  return headingFallback
}

function countMemoryEntries(markdown: string): number {
  const lines = markdown
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !/^#+\s+/.test(line))
  if (lines.length === 0) return 0
  const bullets = lines.filter(line => /^(?:[-*+]|\d+\.)\s+\S/.test(line))
  return bullets.length > 0 ? bullets.length : lines.length
}

function BotPersonaTabContent({ bot }: { bot: BotDetail }) {
  const t = useT()
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const botId = bot.id
  const initialLook = bot.lookAround ?? DEFAULT_BOT_LOOK_AROUND
  const initialTidy = bot.tidyUp ?? DEFAULT_BOT_TIDY_UP
  const [name, setName] = useState(bot.name)
  const [description, setDescription] = useState(bot.description)
  const [tone, setTone] = useState<BotTone>(bot.tone)
  const [glyph, setGlyph] = useState<BotGlyph>(bot.glyph)
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(bot.avatarDataUrl ?? null)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [subview, setSubview] = useState<'main' | 'soul' | 'memory'>('main')
  const [soulMarkdown, setSoulMarkdown] = useState(bot.soulMarkdown)
  const [autonomy, setAutonomy] = useState<BotAutonomy>(bot.autonomy)
  const [notificationPolicy, setNotificationPolicy] = useState<BotNotificationPolicy>(() =>
    normalizeBotNotificationPolicy(bot.notificationPolicy ?? DEFAULT_BOT_NOTIFICATION_POLICY),
  )
  const [standingRules, setStandingRules] = useState<BotStandingRulesConfig | null>(bot.standingRules ?? null)
  const [workerModelDraft, setWorkerModelDraft] = useState<BotWorkerModelDraft>(() =>
    parseBotWorkerModelDraft(bot.workerModel),
  )
  const [workerThinkingLevel, setWorkerThinkingLevel] = useState<string | null>(bot.workerThinkingLevel ?? null)
  const [skills, setSkills] = useState<string[]>(bot.skills)
  const [skillDraft, setSkillDraft] = useState('')
  const [addingSkill, setAddingSkill] = useState(false)
  const [lookOn, setLookOn] = useState<boolean>(Boolean(initialLook.on))
  const [lookEvery, setLookEvery] = useState<BotLookAroundCadence>(initialLook.every)
  const [lookWeekdaysOnly, setLookWeekdaysOnly] = useState<boolean>(Boolean(initialLook.weekdaysOnly))
  const [lookFocus, setLookFocus] = useState<string>(initialLook.focus ?? '')
  const [lookBusy, setLookBusy] = useState(false)
  const [lookStopping, setLookStopping] = useState(false)
  const [tidyOn, setTidyOn] = useState<boolean>(Boolean(initialTidy.on))
  const [tidyEvery, setTidyEvery] = useState<BotTidyUpCadence>(initialTidy.every)
  const [tidyBusy, setTidyBusy] = useState(false)
  const [tidyStopping, setTidyStopping] = useState(false)
  const [memoryMarkdown, setMemoryMarkdown] = useState('')

  const pendingPatchRef = useRef<Partial<Omit<BotUpdateInput, 'id'>>>({})
  const patchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const microtaskPendingRef = useRef(false)
  const pendingMemoryRef = useRef<string | null>(null)
  const memoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flightRef = useRef<Promise<unknown>>(Promise.resolve())
  const dirtySeqRef = useRef<Record<string, number>>({})
  const dirtyFieldsRef = useRef<Set<string>>(new Set())
  const focusedFieldRef = useRef<string | null>(null)
  const composingFieldRef = useRef<string | null>(null)

  const liveUpNextState = snap.activityByBotId[botId]?.upNext?.state
  const lookRunning = lookBusy || Boolean(liveUpNextState?.running)
  const lookScheduleParts = [
    liveUpNextState?.lastLookedAt
      ? t('bots_up_next_last_checked').replace('{time}', formatRelativeShort(liveUpNextState.lastLookedAt, locale))
      : null,
    lookOn && liveUpNextState?.nextAt && !bot.paused
      ? t('bots_up_next_next_slot').replace('{time}', formatSlotTime(liveUpNextState.nextAt, locale))
      : null,
  ].filter((part): part is string => Boolean(part))
  const liveTidyState = snap.activityByBotId[botId]?.tidyUp
  const tidyRunning = tidyBusy || Boolean(liveTidyState?.running)

  const markDirty = (field: string) => {
    dirtyFieldsRef.current.add(field)
    dirtySeqRef.current[field] = (dirtySeqRef.current[field] ?? 0) + 1
  }

  const flushBotPatch = () => {
    if (patchTimerRef.current !== null) {
      clearTimeout(patchTimerRef.current)
      patchTimerRef.current = null
    }
    const patch = pendingPatchRef.current
    const keys = Object.keys(patch)
    if (keys.length === 0) return
    pendingPatchRef.current = {}
    const seqSnapshot: Record<string, number> = {}
    for (const key of keys) {
      seqSnapshot[key] = dirtySeqRef.current[key] ?? 0
    }
    flightRef.current = flightRef.current
      .catch(() => {})
      .then(async () => {
        try {
          await updateBotProfile({ id: botId, ...patch })
        } catch (error: any) {
          notifyBotActionErrorOnce(error)
        } finally {
          for (const key of keys) {
            if ((dirtySeqRef.current[key] ?? 0) === seqSnapshot[key]) {
              dirtyFieldsRef.current.delete(key)
            }
          }
          if (patch.lookAround && (dirtySeqRef.current.lookFocus ?? 0) === (seqSnapshot.lookAround ?? -1)) {
            dirtyFieldsRef.current.delete('lookFocus')
          }
        }
      })
  }

  const queueBotPatch = (
    patch: Partial<Omit<BotUpdateInput, 'id'>>,
    mode: 'immediate' | 'short-debounce' | 'debounce' | 'hold',
  ) => {
    pendingPatchRef.current = {
      ...pendingPatchRef.current,
      ...patch,
      ...(patch.lookAround
        ? { lookAround: { ...pendingPatchRef.current.lookAround, ...patch.lookAround } }
        : {}),
      ...(patch.tidyUp
        ? { tidyUp: { ...pendingPatchRef.current.tidyUp, ...patch.tidyUp } }
        : {}),
      ...(patch.proactiveWatch
        ? {
          proactiveWatch: {
            ...pendingPatchRef.current.proactiveWatch,
            ...patch.proactiveWatch,
            ...(patch.proactiveWatch.sources
              ? {
                sources: {
                  ...pendingPatchRef.current.proactiveWatch?.sources,
                  ...patch.proactiveWatch.sources,
                },
              }
              : {}),
          },
        }
        : {}),
    }
    if (mode === 'hold') return
    if (mode === 'immediate') {
      if (!microtaskPendingRef.current) {
        microtaskPendingRef.current = true
        queueMicrotask(() => {
          microtaskPendingRef.current = false
          flushBotPatch()
        })
      }
      return
    }
    if (patchTimerRef.current !== null) clearTimeout(patchTimerRef.current)
    const delay = mode === 'short-debounce' ? 180 : 350
    patchTimerRef.current = setTimeout(() => {
      patchTimerRef.current = null
      flushBotPatch()
    }, delay)
  }

  const flushMemory = () => {
    if (memoryTimerRef.current !== null) {
      clearTimeout(memoryTimerRef.current)
      memoryTimerRef.current = null
    }
    const nextMem = pendingMemoryRef.current
    if (nextMem === null) return
    pendingMemoryRef.current = null
    const seq = dirtySeqRef.current.memoryMarkdown ?? 0
    flightRef.current = flightRef.current
      .catch(() => {})
      .then(async () => {
        try {
          if (window.klaus?.bots?.writeMemory) {
            await window.klaus.bots.writeMemory({ id: botId, memoryMarkdown: nextMem })
          }
        } catch (error: any) {
          ;(window as any).showToast?.(formatBotUserFacingError(error))
        } finally {
          if ((dirtySeqRef.current.memoryMarkdown ?? 0) === seq) {
            dirtyFieldsRef.current.delete('memoryMarkdown')
          }
        }
      })
  }

  const queueMemorySave = (nextMem: string, mode: 'debounce' | 'hold') => {
    pendingMemoryRef.current = nextMem
    if (mode === 'hold') return
    if (memoryTimerRef.current !== null) clearTimeout(memoryTimerRef.current)
    memoryTimerRef.current = setTimeout(() => {
      memoryTimerRef.current = null
      flushMemory()
    }, 350)
  }

  useEffect(() => {
    return () => {
      flushBotPatch()
      flushMemory()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    window.klaus?.bots?.readMemory({ id: botId }).then((mem: BotMemorySnapshot) => {
      if (!cancelled && !dirtyFieldsRef.current.has('memoryMarkdown') && focusedFieldRef.current !== 'memoryMarkdown') {
        setMemoryMarkdown(mem.memoryMarkdown)
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [botId])

  useEffect(() => {
    const canSync = (field: string) => !dirtyFieldsRef.current.has(field) && focusedFieldRef.current !== field
    const nextLook = bot.lookAround ?? DEFAULT_BOT_LOOK_AROUND
    const nextTidy = bot.tidyUp ?? DEFAULT_BOT_TIDY_UP
    if (canSync('name')) setName(bot.name)
    if (canSync('description')) setDescription(bot.description)
    if (canSync('tone')) setTone(bot.tone)
    if (canSync('glyph')) setGlyph(bot.glyph)
    if (canSync('avatarDataUrl')) setAvatarDataUrl(bot.avatarDataUrl ?? null)
    if (canSync('soulMarkdown')) setSoulMarkdown(bot.soulMarkdown)
    if (canSync('autonomy')) setAutonomy(bot.autonomy)
    if (canSync('notificationPolicy')) {
      setNotificationPolicy(normalizeBotNotificationPolicy(bot.notificationPolicy ?? DEFAULT_BOT_NOTIFICATION_POLICY))
    }
    if (canSync('standingRules')) setStandingRules(bot.standingRules ?? null)
    if (canSync('workerModel')) setWorkerModelDraft(parseBotWorkerModelDraft(bot.workerModel))
    if (canSync('workerThinkingLevel')) setWorkerThinkingLevel(bot.workerThinkingLevel ?? null)
    if (canSync('skills')) setSkills(bot.skills)
    if (canSync('lookAround')) {
      setLookOn(Boolean(nextLook.on))
      setLookEvery(nextLook.every)
      setLookWeekdaysOnly(Boolean(nextLook.weekdaysOnly))
      if (focusedFieldRef.current !== 'lookFocus') {
        setLookFocus(nextLook.focus ?? '')
      }
    }
    if (canSync('tidyUp')) {
      setTidyOn(Boolean(nextTidy.on))
      setTidyEvery(nextTidy.every)
    }
  }, [bot.updatedAt])

  const handleAddSkill = () => {
    const nextSkill = skillDraft.trim()
    if (!nextSkill) {
      setAddingSkill(false)
      return
    }
    if (!skills.includes(nextSkill)) {
      const nextSkills = [...skills, nextSkill]
      setSkills(nextSkills)
      markDirty('skills')
      queueBotPatch({ skills: nextSkills }, 'immediate')
    }
    setSkillDraft('')
    setAddingSkill(false)
  }

  const handleRemoveSkill = (skill: string) => {
    const nextSkills = skills.filter(s => s !== skill)
    setSkills(nextSkills)
    markDirty('skills')
    queueBotPatch({ skills: nextSkills }, 'immediate')
  }

  const exitSubview = () => {
    focusedFieldRef.current = null
    composingFieldRef.current = null
    flushBotPatch()
    flushMemory()
    setSubview('main')
  }

  const memoryIndexBudget = useMemo(() => inspectMemoryIndexBudget(memoryMarkdown), [memoryMarkdown])

  if (subview === 'soul' || subview === 'memory') {
    const isSoul = subview === 'soul'
    const fileName = isSoul ? 'SOUL.md' : 'MEMORY.md'
    const subviewLabel = isSoul ? t('bots_config_soul_row') : t('bots_config_memory_row')
    return (
      <div className={styles.subviewRoot} data-bot-subview={subview}>
        <div className={styles.subviewBar}>
          <button
            type="button"
            className={styles.subviewBackBtn}
            data-bot-subview-back="true"
            onClick={exitSubview}
          >
            <Icon name="back" size={13} />
            <span>{t('bots_config_back')}</span>
          </button>
          <div className={styles.subviewTitleWrap}>
            <span className={styles.subviewTitle}>{subviewLabel}</span>
            {!isSoul ? (
              <FieldInfoButton
                label={subviewLabel}
                infoKey="bot-memory-info"
                items={[t('bots_settings_memory_desc')]}
              />
            ) : null}
          </div>
          <button
            type="button"
            className={styles.panelLinkBtn}
            onClick={() => openBotFileInWorkspace(bot, fileName)}
          >
            <Icon name="workspace" size={12} />
            <span>{t('bots_settings_open_file')}</span>
          </button>
        </div>
        <div className={styles.subviewEditorWrap}>
          {!isSoul ? (
            <MemoryIndexBudgetBanner budget={memoryIndexBudget} variant="compact" />
          ) : null}
          {isSoul ? (
            <textarea
              className={styles.subviewTextarea}
              data-bot-subview-textarea="soul"
              aria-label={t('bots_create_soul_label')}
              value={soulMarkdown}
              onFocus={() => { focusedFieldRef.current = 'soulMarkdown' }}
              onCompositionStart={() => { composingFieldRef.current = 'soulMarkdown' }}
              onCompositionEnd={e => {
                composingFieldRef.current = null
                markDirty('soulMarkdown')
                queueBotPatch({ soulMarkdown: e.currentTarget.value }, 'debounce')
              }}
              onChange={e => {
                const nextVal = e.target.value
                setSoulMarkdown(nextVal)
                markDirty('soulMarkdown')
                queueBotPatch({ soulMarkdown: nextVal }, composingFieldRef.current === 'soulMarkdown' ? 'hold' : 'debounce')
              }}
              onBlur={() => {
                focusedFieldRef.current = null
                composingFieldRef.current = null
                flushBotPatch()
              }}
            />
          ) : (
            <textarea
              className={styles.subviewTextarea}
              data-bot-subview-textarea="memory"
              aria-label={t('bots_settings_memory_label')}
              value={memoryMarkdown}
              placeholder={t('bots_settings_memory_placeholder')}
              onFocus={() => { focusedFieldRef.current = 'memoryMarkdown' }}
              onCompositionStart={() => { composingFieldRef.current = 'memoryMarkdown' }}
              onCompositionEnd={e => {
                composingFieldRef.current = null
                markDirty('memoryMarkdown')
                queueMemorySave(e.currentTarget.value, 'debounce')
              }}
              onChange={e => {
                const nextVal = e.target.value
                setMemoryMarkdown(nextVal)
                markDirty('memoryMarkdown')
                queueMemorySave(nextVal, composingFieldRef.current === 'memoryMarkdown' ? 'hold' : 'debounce')
              }}
              onBlur={() => {
                focusedFieldRef.current = null
                composingFieldRef.current = null
                flushMemory()
              }}
            />
          )}
        </div>
      </div>
    )
  }

  const soulPreview = summarizeSoulPreview(soulMarkdown) || t('bots_config_soul_empty')
  const memoryEntryCount = countMemoryEntries(memoryMarkdown)
  const memoryMetaBase = memoryEntryCount > 0
    ? t('bots_config_memory_count').replace('{count}', String(memoryEntryCount))
    : t('bots_config_memory_empty')
  const tidyErrorSummary = !tidyRunning ? summarizeBotTidyUpError(liveTidyState?.error, t) : null
  const memoryMetaLine = [
    memoryMetaBase,
    memoryEntryCount > 0 && liveTidyState?.lastTidiedAt
      ? t('bots_tidy_last_run').replace('{time}', formatRelativeShort(liveTidyState.lastTidiedAt, locale))
      : null,
    tidyErrorSummary ? t('bots_tidy_last_failed_short') : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')

  return (
    <div className={styles.panelScrollBody}>
      <div className={styles.configSections}>
        <section className={styles.configGroup}>
          <div className={styles.configGroupHeading}>{t('bots_config_group_identity')}</div>
          <div className={styles.identityHeroRow}>
            <button
              type="button"
              className={`${styles.identityAvatarBtn}${appearanceOpen ? ` ${styles.identityAvatarBtnOpen}` : ''}`}
              data-bot-appearance-toggle="true"
              aria-expanded={appearanceOpen}
              aria-label={t('bots_create_color_label')}
              onClick={() => setAppearanceOpen(prev => !prev)}
            >
              <BotAvatar tone={tone} glyph={glyph} avatarUrl={avatarDataUrl} size={26} />
              <span className={styles.identityAvatarEditBadge} aria-hidden="true">
                <Icon name="edit" size={10} />
              </span>
            </button>
            <input
              type="text"
              className={styles.input}
              aria-label={t('bots_create_name_label')}
              value={name}
              placeholder={t('bots_create_name_placeholder')}
              onFocus={() => { focusedFieldRef.current = 'name' }}
              onCompositionStart={() => { composingFieldRef.current = 'name' }}
              onCompositionEnd={e => {
                composingFieldRef.current = null
                const trimmed = e.currentTarget.value.trim()
                if (trimmed) {
                  markDirty('name')
                  queueBotPatch({ name: trimmed }, 'debounce')
                }
              }}
              onChange={e => {
                const nextVal = e.target.value
                setName(nextVal)
                const trimmed = nextVal.trim()
                if (!trimmed) {
                  delete pendingPatchRef.current.name
                  return
                }
                markDirty('name')
                queueBotPatch({ name: trimmed }, composingFieldRef.current === 'name' ? 'hold' : 'debounce')
              }}
              onBlur={() => {
                focusedFieldRef.current = null
                composingFieldRef.current = null
                if (!name.trim()) {
                  delete pendingPatchRef.current.name
                  dirtyFieldsRef.current.delete('name')
                  setName(bot.name)
                  return
                }
                flushBotPatch()
              }}
            />
          </div>

          {appearanceOpen ? (
            <div className={styles.appearancePopoverWrap}>
              <BotAppearancePicker
                key={bot.id}
                compact
                tone={tone}
                glyph={glyph}
                avatarDataUrl={avatarDataUrl}
                onToneChange={nextTone => {
                  setTone(nextTone)
                  markDirty('tone')
                  queueBotPatch({ tone: nextTone }, 'immediate')
                }}
                onGlyphChange={nextGlyph => {
                  setGlyph(nextGlyph)
                  markDirty('glyph')
                  queueBotPatch({ glyph: nextGlyph }, 'immediate')
                }}
                onAvatarChange={nextAvatar => {
                  setAvatarDataUrl(nextAvatar)
                  markDirty('avatarDataUrl')
                  queueBotPatch({ avatarDataUrl: nextAvatar }, nextAvatar === null ? 'immediate' : 'short-debounce')
                }}
              />
              <div className={styles.appearanceDoneRow}>
                <button
                  type="button"
                  className={styles.panelLinkBtn}
                  onClick={() => setAppearanceOpen(false)}
                >
                  {t('bots_config_done')}
                </button>
              </div>
            </div>
          ) : null}

          <input
            type="text"
            className={styles.input}
            aria-label={t('bots_create_desc_label')}
            value={description}
            placeholder={t('bots_create_desc_placeholder')}
            onFocus={() => { focusedFieldRef.current = 'description' }}
            onCompositionStart={() => { composingFieldRef.current = 'description' }}
            onCompositionEnd={e => {
              composingFieldRef.current = null
              markDirty('description')
              queueBotPatch({ description: e.currentTarget.value.trim() }, 'debounce')
            }}
            onChange={e => {
              const nextVal = e.target.value
              setDescription(nextVal)
              markDirty('description')
              queueBotPatch({ description: nextVal.trim() }, composingFieldRef.current === 'description' ? 'hold' : 'debounce')
            }}
            onBlur={() => {
              focusedFieldRef.current = null
              composingFieldRef.current = null
              flushBotPatch()
            }}
          />
        </section>

        <section className={styles.configGroup}>
          <div className={styles.configGroupHeading}>{t('bots_config_group_behavior')}</div>
          <div className={styles.field}>
            <div className={styles.labelWithInfo}>
              <span className={styles.label}>{t('bots_create_autonomy_label')}</span>
              <FieldInfoButton
                label={t('bots_create_autonomy_label')}
                infoKey="bot-autonomy-info"
                items={[
                  { title: t('bots_autonomy_ask'), body: t('bots_autonomy_ask_desc') },
                  { title: t('bots_autonomy_auto'), body: t('bots_autonomy_auto_desc') },
                ]}
              />
            </div>
            <div className={styles.segmentedControl} role="radiogroup" aria-label={t('bots_create_autonomy_label')}>
              <button
                type="button"
                role="radio"
                aria-checked={autonomy === 'ask'}
                className={`${styles.segmentBtn}${autonomy === 'ask' ? ` ${styles.segmentBtnActive}` : ''}`}
                onClick={() => {
                  if (autonomy === 'ask') return
                  setAutonomy('ask')
                  markDirty('autonomy')
                  queueBotPatch({ autonomy: 'ask' }, 'immediate')
                }}
              >
                {t('bots_autonomy_ask')}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={autonomy === 'auto'}
                className={`${styles.segmentBtn}${autonomy === 'auto' ? ` ${styles.segmentBtnActive}` : ''}`}
                onClick={() => {
                  if (autonomy === 'auto') return
                  setAutonomy('auto')
                  markDirty('autonomy')
                  queueBotPatch({ autonomy: 'auto' }, 'immediate')
                }}
              >
                {t('bots_autonomy_auto_short')}
              </button>
            </div>
          </div>

          <BotStandingRulesEditor
            idPrefix="bot-settings"
            autonomy={autonomy}
            value={standingRules}
            onChange={next => {
              setStandingRules(next)
              markDirty('standingRules')
              queueBotPatch({ standingRules: next }, 'immediate')
            }}
          />

          <BotNotificationPolicySection
            value={notificationPolicy}
            infoKey="bot-notification-policy-info"
            onChange={nextPolicy => {
              setNotificationPolicy(nextPolicy)
              markDirty('notificationPolicy')
              queueBotPatch({ notificationPolicy: nextPolicy }, 'immediate')
            }}
          />

          <BotWorkerModelPicker
            idPrefix="bots-settings-worker-model"
            compact
            compactHintInPopover
            draft={workerModelDraft}
            thinkingLevel={workerThinkingLevel}
            onChange={nextDraft => {
              setWorkerModelDraft(nextDraft)
              const resolved = resolveBotWorkerModelDraft(nextDraft)
              if (resolved.ok) {
                markDirty('workerModel')
                queueBotPatch({ workerModel: resolved.value }, 'immediate')
              }
            }}
            onThinkingLevelChange={nextLevel => {
              setWorkerThinkingLevel(nextLevel)
              markDirty('workerThinkingLevel')
              queueBotPatch({ workerThinkingLevel: nextLevel }, 'immediate')
            }}
          />
        </section>

        <section className={styles.configGroup}>
          <div className={styles.configGroupHeading}>{t('bots_config_group_context')}</div>
          <div className={styles.drillCard}>
            <button
              type="button"
              className={styles.drillRow}
              data-bot-open-subview="soul"
              onClick={() => setSubview('soul')}
            >
              <div className={styles.drillRowMain}>
                <div className={styles.drillRowTitleLine}>
                  <span className={styles.drillRowTitle}>{t('bots_config_soul_row')}</span>
                  <span className={styles.drillRowFileBadge}>SOUL.md</span>
                </div>
                <div className={styles.drillRowPreview}>{soulPreview}</div>
              </div>
              <span className={styles.drillRowChevron} aria-hidden="true">
                <Icon name="chevron-right" size={14} />
              </span>
            </button>

            <button
              type="button"
              className={styles.drillRow}
              data-bot-open-subview="memory"
              onClick={() => setSubview('memory')}
            >
              <div className={styles.drillRowMain}>
                <div className={styles.drillRowTitleLine}>
                  <span className={styles.drillRowTitle}>{t('bots_config_memory_row')}</span>
                  <span className={styles.drillRowFileBadge}>MEMORY.md</span>
                  {memoryIndexBudget.exceeded ? (
                    <span className={styles.drillRowWarnBadge} data-memory-index-badge="exceeded">
                      {t('memory_index_budget_badge')}
                    </span>
                  ) : null}
                </div>
                <div className={styles.drillRowPreview}>{memoryMetaLine}</div>
              </div>
              <span className={styles.drillRowChevron} aria-hidden="true">
                <Icon name="chevron-right" size={14} />
              </span>
            </button>
          </div>

          <div className={styles.field}>
            <div className={styles.labelWithInfo}>
              <span className={styles.label}>{t('bots_conn_skills_title')}</span>
              <FieldInfoButton
                label={t('bots_conn_skills_title')}
                infoKey="bot-skills-info"
                items={[t('bots_conn_skills_desc')]}
              />
            </div>
            <div className={styles.panelChipRow}>
              {skills.map(skill => (
                <span key={skill} className={styles.skillPill}>
                  <span>{skill}</span>
                  <button
                    type="button"
                    className={styles.skillPillRemove}
                    aria-label={skill}
                    onClick={() => handleRemoveSkill(skill)}
                  >
                    ×
                  </button>
                </span>
              ))}
              {addingSkill ? (
                <input
                  type="text"
                  autoFocus
                  className={styles.skillInlineInput}
                  data-bot-skill-input="true"
                  value={skillDraft}
                  placeholder={t('bots_conn_skills_placeholder')}
                  onChange={e => setSkillDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAddSkill()
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setSkillDraft('')
                      setAddingSkill(false)
                    }
                  }}
                  onBlur={() => {
                    if (skillDraft.trim()) {
                      handleAddSkill()
                    } else {
                      setAddingSkill(false)
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  className={styles.skillAddChip}
                  data-bot-skill-add-toggle="true"
                  onClick={() => setAddingSkill(true)}
                >
                  <Icon name="plus" size={11} />
                  <span>{t('bots_skills_add_chip')}</span>
                </button>
              )}
            </div>
          </div>
        </section>

        <section className={styles.configGroup}>
          <div className={styles.configGroupHeading}>{t('bots_config_group_automation')}</div>
          <div className={styles.compactSwitchCard} data-bot-look-card={bot.id}>
            <div className={styles.compactSwitchHead}>
              <div className={styles.labelWithInfo}>
                <span className={styles.label}>{t('bots_look_settings_title')}</span>
                <FieldInfoButton
                  label={t('bots_look_settings_title')}
                  infoKey="bot-look-info"
                  items={[t('bots_look_settings_desc')]}
                />
              </div>
              <label className={styles.pillSwitch}>
                <input
                  type="checkbox"
                  checked={lookOn}
                  aria-label={t('bots_look_enable_label')}
                  onChange={e => {
                    const nextOn = e.target.checked
                    setLookOn(nextOn)
                    markDirty('lookAround')
                    queueBotPatch({ lookAround: { on: nextOn } }, 'immediate')
                  }}
                />
                <span className={styles.pillSwitchTrack} />
              </label>
            </div>

            {lookOn && (
              <div className={styles.lookSettingsFields}>
                <DropdownSelect
                  triggerId="bots-look-cadence-trigger"
                  ariaLabel={t('bots_look_cadence_label')}
                  block
                  value={lookEvery}
                  items={BOT_LOOK_AROUND_CADENCES.map(cad => ({
                    value: cad,
                    label: t(cadenceLabelKey(cad)),
                  }))}
                  onChange={val => {
                    const nextCad = val as BotLookAroundCadence
                    setLookEvery(nextCad)
                    markDirty('lookAround')
                    queueBotPatch({ lookAround: { every: nextCad } }, 'immediate')
                  }}
                />

                <div className={styles.compactSwitchRow}>
                  <span className={styles.compactSubLabel}>{t('bots_look_weekdays_short')}</span>
                  <label className={styles.pillSwitch}>
                    <input
                      type="checkbox"
                      checked={lookWeekdaysOnly}
                      aria-label={t('bots_look_weekdays_only')}
                      onChange={e => {
                        const nextWeekdays = e.target.checked
                        setLookWeekdaysOnly(nextWeekdays)
                        markDirty('lookAround')
                        queueBotPatch({ lookAround: { weekdaysOnly: nextWeekdays } }, 'immediate')
                      }}
                    />
                    <span className={styles.pillSwitchTrack} />
                  </label>
                </div>

                <input
                  type="text"
                  className={styles.input}
                  aria-label={t('bots_look_focus_label')}
                  value={lookFocus}
                  placeholder={t('bots_look_focus_placeholder')}
                  onFocus={() => { focusedFieldRef.current = 'lookFocus' }}
                  onCompositionStart={() => { composingFieldRef.current = 'lookFocus' }}
                  onCompositionEnd={e => {
                    composingFieldRef.current = null
                    markDirty('lookAround')
                    queueBotPatch({ lookAround: { focus: e.currentTarget.value.trim() } }, 'debounce')
                  }}
                  onChange={e => {
                    const nextVal = e.target.value
                    setLookFocus(nextVal)
                    markDirty('lookAround')
                    queueBotPatch({ lookAround: { focus: nextVal.trim() } }, composingFieldRef.current === 'lookFocus' ? 'hold' : 'debounce')
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null
                    composingFieldRef.current = null
                    flushBotPatch()
                  }}
                />
              </div>
            )}

            <div className={styles.needsYouFoot}>
              <button
                type="button"
                className={styles.panelSubtleBtn}
                aria-busy={lookStopping || undefined}
                disabled={(bot.paused && !lookRunning) || lookStopping}
                data-bot-look-action={lookRunning ? 'stop' : 'run'}
                onClick={() => {
                  if (lookRunning) {
                    if (lookStopping) return
                    setLookStopping(true)
                    setLookBusy(false)
                    void stopBotLookRun(bot.id)
                      .catch(notifyBotPanelActionError)
                      .finally(() => setLookStopping(false))
                    return
                  }
                  setLookBusy(true)
                  void triggerBotLookNow(bot.id).finally(() => setLookBusy(false))
                }}
              >
                <AsyncButtonContent busy={lookStopping} busyLabel={t('bots_up_next_stopping')}>
                  {lookRunning ? t('bots_up_next_stop') : t('bots_up_next_look_now')}
                </AsyncButtonContent>
              </button>
              {lookRunning ? (
                <span className={styles.panelMetaTime}>{t('bots_up_next_looking')}</span>
              ) : lookScheduleParts.length > 0 ? (
                <span className={styles.panelMetaTime}>{lookScheduleParts.join(' · ')}</span>
              ) : null}
            </div>
          </div>

          <div className={styles.compactSwitchCard} data-bot-tidy-card={bot.id}>
            <div className={styles.compactSwitchHead}>
              <div className={styles.labelWithInfo}>
                <span className={styles.label}>{t('bots_tidy_settings_title')}</span>
                <FieldInfoButton
                  label={t('bots_tidy_settings_title')}
                  infoKey="bot-tidy-info"
                  items={[t('bots_tidy_settings_desc')]}
                />
              </div>
              <label className={styles.pillSwitch}>
                <input
                  type="checkbox"
                  checked={tidyOn}
                  aria-label={t('bots_tidy_enable_label')}
                  onChange={e => {
                    const nextOn = e.target.checked
                    setTidyOn(nextOn)
                    markDirty('tidyUp')
                    queueBotPatch({ tidyUp: { on: nextOn } }, 'immediate')
                  }}
                />
                <span className={styles.pillSwitchTrack} />
              </label>
            </div>

            {tidyOn && (
              <DropdownSelect
                triggerId="bots-tidy-cadence-trigger"
                ariaLabel={t('bots_tidy_cadence_label')}
                block
                value={tidyEvery}
                items={BOT_TIDY_UP_CADENCES.map(cad => ({
                  value: cad,
                  label: t(tidyCadenceLabelKey(cad)),
                }))}
                onChange={val => {
                  const nextCad = val as BotTidyUpCadence
                  setTidyEvery(nextCad)
                  markDirty('tidyUp')
                  queueBotPatch({ tidyUp: { every: nextCad } }, 'immediate')
                }}
              />
            )}

            {tidyErrorSummary && (
              <div className={styles.tidyErrorNotice} role="status" data-bot-tidy-error="true">
                {t('bots_tidy_error_banner').replace('{reason}', tidyErrorSummary)}
              </div>
            )}

            <div className={styles.needsYouFoot}>
              <button
                type="button"
                className={styles.panelSubtleBtn}
                aria-busy={tidyStopping || undefined}
                disabled={tidyStopping}
                data-bot-tidy-action={tidyRunning ? 'stop' : 'run'}
                onClick={() => {
                  if (tidyRunning) {
                    if (tidyStopping) return
                    setTidyStopping(true)
                    setTidyBusy(false)
                    void stopBotMemoryTidyRun(bot.id)
                      .catch(notifyBotPanelActionError)
                      .finally(() => setTidyStopping(false))
                    return
                  }
                  setTidyBusy(true)
                  void triggerBotMemoryTidyNow(bot.id)
                    .then(mem => {
                      if (mem?.memoryMarkdown !== undefined && !dirtyFieldsRef.current.has('memoryMarkdown')) {
                        setMemoryMarkdown(mem.memoryMarkdown)
                      }
                    })
                    .catch((error: unknown) => {
                      notifyBotActionErrorOnce(error)
                    })
                    .finally(() => setTidyBusy(false))
                }}
              >
                <AsyncButtonContent busy={tidyStopping} busyLabel={t('bots_tidy_stopping')}>
                  {tidyRunning ? t('bots_tidy_stop') : t('bots_tidy_run_now')}
                </AsyncButtonContent>
              </button>
              {tidyRunning && (
                <span className={styles.panelMetaTime}>{t('bots_tidy_running')}</span>
              )}
              {!tidyRunning && liveTidyState?.lastTidiedAt ? (
                <span className={styles.panelMetaTime}>
                  {t('bots_tidy_last_run').replace('{time}', formatRelativeShort(liveTidyState.lastTidiedAt, locale))}
                  {liveTidyState.lastSummary
                    ? ` · ${t('bots_tidy_summary_stats')
                        .replace('{added}', String(liveTidyState.lastSummary.addedCount))
                        .replace('{removed}', String(liveTidyState.lastSummary.archivedCount))}`
                    : ''}
                </span>
              ) : !tidyRunning && tidyOn && liveTidyState?.nextAt ? (
                <span className={styles.panelMetaTime}>
                  {t('bots_tidy_next_slot').replace('{time}', formatSlotTime(liveTidyState.nextAt, locale))}
                </span>
              ) : null}
            </div>
          </div>

          <BotProactiveWatchSection
            bot={bot}
            snapshot={snap.activityByBotId[botId]?.proactiveWatch}
            connectors={snap.activityByBotId[botId]?.connectors ?? []}
            onPatchConfig={watchPatch => {
              markDirty('proactiveWatch')
              queueBotPatch({ proactiveWatch: watchPatch }, 'immediate')
            }}
          />
        </section>

        <div className={styles.panelFooterActions}>
          <button
            type="button"
            className={styles.dangerBtn}
            data-bot-delete={bot.id}
            onClick={() => void confirmAndDeleteBot(bot)}
          >
            <Icon name="trash" size={14} />
            <span>{t('bots_settings_delete_btn')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function notifyBotPanelActionError(error: unknown): void {
  notifyBotActionErrorOnce(error)
}

function extractLiveSingleWorkerAsk(
  prompts: readonly SessionPendingPromptItem[],
): { prompt: SessionPendingPromptItem; questionText: string; options: NeedsYouDecisionOption[]; multiSelect: boolean } | null {
  for (const prompt of prompts) {
    if (prompt.kind !== 'ask') continue
    if ((prompt.req.responseChannel as string | undefined) === 'async-question') continue
    const rawQuestions = Array.isArray(prompt.req.toolInput?.questions) ? prompt.req.toolInput.questions : []
    if (rawQuestions.length !== 1) continue
    const q = rawQuestions[0] as { question?: unknown; options?: unknown[]; multiSelect?: unknown } | undefined
    if (!q || typeof q.question !== 'string' || !q.question.trim() || !Array.isArray(q.options)) continue
    const options: NeedsYouDecisionOption[] = []
    for (const rawOpt of q.options) {
      if (!rawOpt || typeof rawOpt !== 'object') continue
      const o = rawOpt as { label?: unknown; description?: unknown; recommended?: unknown }
      const rawLabel = typeof o.label === 'string' ? o.label.trim() : ''
      if (!rawLabel) continue
      const parsed = stripBotOptionRecommendedSuffix(rawLabel)
      const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined
      options.push({
        displayLabel: parsed.label,
        rawLabel,
        description,
        recommended: o.recommended === true || parsed.hadSuffix,
      })
    }
    if (options.length === 0) continue
    return {
      prompt,
      questionText: q.question.trim(),
      options,
      multiSelect: q.multiSelect === true,
    }
  }
  return null
}

export function NeedsYouCard({
  bot,
  item,
  dispatchedLookup,
  showBotOwner = false,
}: {
  bot: BotDetail
  item: BotItem
  dispatchedLookup: Map<string, BotDispatchedSessionInfo>
  showBotOwner?: boolean
}) {
  const t = useT()
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const activity = snap.activityByBotId[bot.id]
  const [sending, setSending] = useState(false)
  const linkedSessionId = item.linkedSessionIds[0] ?? null
  const linkedInfo = linkedSessionId ? dispatchedLookup.get(linkedSessionId) : undefined
  const linkedWorkerWaiting = Boolean(linkedSessionId && linkedInfo?.waiting === true)
  const isApprovalWait = linkedInfo?.waitingKind === 'approval'

  // Subscribe to live pending approval/question prompts for a waiting linked Worker
  // so a single-question AskUserQuestion can be answered directly inside the card.
  const promptSigRef = useRef('')
  const promptCacheRef = useRef<SessionPendingPromptItem[]>([])
  const getLinkedPrompts = useCallback((): SessionPendingPromptItem[] => {
    if (!linkedWorkerWaiting || !linkedSessionId) {
      if (promptCacheRef.current.length > 0) {
        promptSigRef.current = ''
        promptCacheRef.current = []
      }
      return promptCacheRef.current
    }
    const list = listPendingPromptsForSessions([linkedSessionId])
    const sig = list.map(p => `${p.kind}:${p.sessionId}:${p.req.requestId}`).join('|')
    if (sig === promptSigRef.current) return promptCacheRef.current
    promptSigRef.current = sig
    promptCacheRef.current = list
    return list
  }, [linkedWorkerWaiting, linkedSessionId])
  const linkedPrompts = useSyncExternalStore(subscribeSessionApprovalPrompts, getLinkedPrompts, getLinkedPrompts)
  const liveWorkerAsk = useMemo(
    () => (linkedWorkerWaiting && !isApprovalWait ? extractLiveSingleWorkerAsk(linkedPrompts) : null),
    [linkedWorkerWaiting, isApprovalWait, linkedPrompts],
  )

  const itemOptions: NeedsYouDecisionOption[] = useMemo(
    () => (item.options ?? []).map((opt: BotItemOption) => {
      const parsed = stripBotOptionRecommendedSuffix(opt.label)
      return {
        displayLabel: parsed.label,
        rawLabel: opt.label,
        description: opt.description,
        recommended: opt.recommended === true || parsed.hadSuffix,
      }
    }),
    [item.options],
  )

  const effectiveOptions = liveWorkerAsk
    ? liveWorkerAsk.options
    : (!linkedWorkerWaiting ? itemOptions : [])
  const effectiveMultiSelect = liveWorkerAsk
    ? liveWorkerAsk.multiSelect
    : Boolean(!linkedWorkerWaiting && item.multiSelect)
  const hasOptions = effectiveOptions.length > 0
  const showOpenSessionOnly = Boolean(linkedWorkerWaiting && linkedSessionId && !liveWorkerAsk)

  const optionsKey = `${item.id}:${liveWorkerAsk?.prompt.req.requestId ?? ''}:${effectiveMultiSelect ? 'm' : 's'}:${effectiveOptions.map(o => `${o.rawLabel}:${o.recommended ? 1 : 0}`).join('|')}`
  const [draft, setDraft] = useState<NeedsYouDecisionDraft>(() =>
    initialNeedsYouDecisionDraft(effectiveOptions, effectiveMultiSelect),
  )
  const prevOptionsKeyRef = useRef(optionsKey)
  useEffect(() => {
    if (prevOptionsKeyRef.current !== optionsKey) {
      prevOptionsKeyRef.current = optionsKey
      setDraft(prev => ({
        ...prev,
        selectedIndices: initialNeedsYouSelectedOptionIndices(effectiveOptions, effectiveMultiSelect),
      }))
    }
  }, [optionsKey, effectiveOptions, effectiveMultiSelect])

  const selectedIndices = draft.selectedIndices
  const reply = draft.reply
  const quickAction = resolveNeedsYouQuickAction(bot.id, item, linkedInfo ?? null, activity)
  const isRetryAction = !hasOptions && (quickAction.kind === 'retry_automation' || quickAction.kind === 'retry_worker')
  const trimmedReply = reply.trim()
  const hasCustomReply = trimmedReply.length > 0
  const submission = resolveNeedsYouDecisionSubmission(draft, effectiveOptions, effectiveMultiSelect)
  const hasSelectedOption = hasOptions && submission.displayLabels.length > 0
  const customAnswerActive = hasOptions && !hasSelectedOption && hasCustomReply
  const customDraftInactive = hasOptions && !effectiveMultiSelect && hasSelectedOption && hasCustomReply
  const isAutomationRunning = !hasOptions && !hasCustomReply && quickAction.kind === 'retry_automation' && quickAction.automation.running
  const canSubmit = hasOptions
    ? submission.canSubmit
    : !isAutomationRunning

  const toggleOption = (idx: number) => {
    if (sending) return
    setDraft(prev => selectNeedsYouOption(prev, idx, effectiveMultiSelect))
  }

  const primaryActionKind = liveWorkerAsk
    ? 'answer_worker_ask'
    : hasOptions
      ? (hasSelectedOption ? 'confirm_options' : hasCustomReply ? 'reply' : 'confirm_options')
      : (hasCustomReply ? 'reply' : quickAction.kind)

  const primaryActionLabel = sending
    ? t(
      hasOptions
        ? 'bots_home_reply_confirming'
        : hasCustomReply
          ? 'bots_home_reply_sending'
          : isRetryAction
            ? 'bots_home_reply_retrying'
            : 'bots_home_reply_confirming',
    )
    : isAutomationRunning
      ? t('bots_auto_status_running')
      : hasOptions
        ? t('bots_home_reply_confirm')
        : hasCustomReply
          ? t('bots_home_reply_send')
          : t(isRetryAction ? 'bots_home_reply_retry' : 'bots_home_reply_confirm')

  const inputPlaceholder = hasOptions
    ? t(effectiveMultiSelect ? 'bots_home_reply_placeholder_options_multi' : 'bots_home_reply_placeholder_options')
    : t(isRetryAction ? 'bots_home_reply_placeholder_retry' : 'bots_home_reply_placeholder')

  const handleSubmit = async () => {
    if (sending || !canSubmit) return
    setSending(true)
    try {
      if (liveWorkerAsk && linkedSessionId) {
        await respondToLiveWorkerAskPrompt(
          linkedSessionId,
          liveWorkerAsk.prompt,
          submission.rawLabels,
          submission.customReply,
        )
        setDraft(prev => ({ ...prev, reply: '' }))
        return
      }
      const chosenLabels = hasOptions ? submission.displayLabels : undefined
      const replyForSubmit = hasOptions ? submission.customReply : trimmedReply
      const outcome = await replyToBotNeedsYouItem(
        bot,
        item,
        replyForSubmit,
        linkedInfo ?? null,
        chosenLabels,
      )
      if (outcome.requiresSessionInteraction && outcome.targetSessionId) {
        jumpFromBotToSession(outcome.targetSessionId, bot.id)
        return
      }
      setDraft(prev => ({ ...prev, reply: '' }))
    } catch (error) {
      notifyBotPanelActionError(error)
    } finally {
      setSending(false)
    }
  }

  const promptText = liveWorkerAsk?.questionText
    || item.question
    || item.summary
    || (linkedWorkerWaiting
      ? t(isApprovalWait ? 'bots_home_waiting_approval_hint' : 'bots_home_waiting_input_hint')
      : '')

  return (
    <div className={styles.needsYouCard}>
      <div className={styles.needsYouHead}>
        {showBotOwner && <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={16} />}
        <span className={styles.needsYouBadge}>
          {linkedWorkerWaiting && isApprovalWait
            ? t('bots_card_status_approval')
            : t('bots_item_status_needs_you')}
        </span>
        <span className={styles.needsYouTitle}>{item.title}</span>
        {item.updatedAt > 0 && (
          <span className={styles.panelMetaTime}>{formatRelativeShort(item.updatedAt, locale)}</span>
        )}
      </div>

      {promptText && (
        <div className={styles.needsYouPrompt}>{promptText}</div>
      )}

      {linkedInfo && (
        <div className={styles.panelChipRow}>
          <button
            type="button"
            className={styles.sessionLinkChip}
            onClick={() => jumpFromBotToSession(linkedInfo.id, bot.id, item)}
          >
            <span>
              {linkedInfo.channelName
                || (linkedInfo.isAutomation && !linkedInfo.projectName ? t('bots_chats_group_automations') : null)
                || linkedInfo.projectName
                || t('bots_card_regular_chat')}
            </span>
            <span>· {linkedInfo.title}</span>
          </button>
        </div>
      )}

      {showOpenSessionOnly && linkedSessionId ? (
        <div className={styles.inlineReplyRow}>
          <button
            type="button"
            className={styles.inlineReplyBtn}
            onClick={() => jumpFromBotToSession(linkedSessionId, bot.id, item)}
          >
            {t(isApprovalWait ? 'bots_home_open_to_approve' : 'bots_home_open_to_respond')}
          </button>
        </div>
      ) : (
        <>
          {hasOptions && (
            <div className={styles.needsYouOptionsWrap}>
              {effectiveMultiSelect && (
                <div className={styles.needsYouMultiHint}>{t('bots_home_options_multi_hint')}</div>
              )}
              <div
                className={styles.needsYouOptions}
                role={effectiveMultiSelect ? 'group' : 'radiogroup'}
                aria-label={promptText || item.title}
              >
              {effectiveOptions.map((opt, idx) => {
                const selected = selectedIndices.includes(idx)
                return (
                  <button
                    key={`${opt.rawLabel}:${idx}`}
                    type="button"
                    role={effectiveMultiSelect ? 'checkbox' : 'radio'}
                    aria-checked={selected}
                    disabled={sending}
                    data-needs-you-option={idx}
                    data-selected={selected ? 'true' : 'false'}
                    className={`${styles.needsYouOption} ${selected ? styles.needsYouOptionSelected : ''}`}
                    onClick={() => toggleOption(idx)}
                  >
                    <span
                      className={`${styles.needsYouOptionBadge} ${effectiveMultiSelect ? styles.needsYouOptionCheckbox : ''}`}
                      aria-hidden="true"
                    >
                      {effectiveMultiSelect
                        ? (selected ? <Icon name="check" size={11} /> : null)
                        : idx + 1}
                    </span>
                    <span className={styles.needsYouOptionBody}>
                      <span className={styles.needsYouOptionLabel}>
                        <span>{opt.displayLabel}</span>
                        {opt.recommended && (
                          <span className={styles.needsYouOptionRec}>{t('bots_home_options_recommended')}</span>
                        )}
                      </span>
                      {opt.description && (
                        <span className={styles.needsYouOptionDesc}>{opt.description}</span>
                      )}
                    </span>
                  </button>
                )
              })}
              </div>
            </div>
          )}

          <div className={styles.inlineReplyRow}>
            <input
              type="text"
              className={`${styles.inlineReplyInput}${customAnswerActive ? ` ${styles.inlineReplyInputActive}` : ''}${customDraftInactive ? ` ${styles.inlineReplyInputMuted}` : ''}`}
              aria-label={hasOptions ? t('question_other') : undefined}
              data-custom-active={customAnswerActive ? 'true' : 'false'}
              value={reply}
              disabled={sending}
              placeholder={inputPlaceholder}
              onFocus={() => setDraft(prev => focusNeedsYouCustomInput(prev, hasOptions, effectiveMultiSelect))}
              onChange={e => {
                const nextValue = e.target.value
                setDraft(prev => changeNeedsYouCustomInput(prev, nextValue, hasOptions, effectiveMultiSelect))
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
            />
            <button
              type="button"
              className={styles.inlineReplyBtn}
              data-needs-you-action={primaryActionKind}
              aria-busy={sending || undefined}
              disabled={sending || !canSubmit}
              onClick={() => void handleSubmit()}
            >
              <AsyncButtonContent busy={sending}>
                {primaryActionLabel}
              </AsyncButtonContent>
            </button>
          </div>
        </>
      )}

      <div className={styles.needsYouFoot}>
        {linkedSessionId && !showOpenSessionOnly && (
          <button
            type="button"
            className={styles.panelSubtleBtn}
            onClick={() => jumpFromBotToSession(linkedSessionId, bot.id, item)}
          >
            {t('bots_card_enter_session')}
          </button>
        )}
        <button
          type="button"
          className={styles.panelSubtleBtn}
          disabled={sending}
          onClick={() => {
            void upsertBotItem({ botId: bot.id, id: item.id, snoozedUntil: Date.now() + 3600_000 }).catch(notifyBotPanelActionError)
          }}
        >
          {t('bots_home_snooze')}
        </button>
        {!liveWorkerAsk && (
          <button
            type="button"
            className={styles.panelSubtleBtn}
            disabled={sending}
            onClick={() => {
              void upsertBotItem({ botId: bot.id, id: item.id, status: 'done', snoozedUntil: null }).catch(notifyBotPanelActionError)
            }}
          >
            {t('bots_home_mark_done')}
          </button>
        )}
      </div>
    </div>
  )
}

function UncoveredWaitingSessionCard({
  bot,
  task,
}: {
  bot: BotDetail
  task: BotDispatchedSessionInfo
}) {
  const t = useT()
  const isApprovalWait = task.waitingKind === 'approval'

  return (
    <div className={styles.needsYouCard}>
      <div className={styles.needsYouHead}>
        <span className={styles.needsYouBadge}>
          {t(isApprovalWait ? 'bots_card_status_approval' : 'bots_card_status_waiting')}
        </span>
        <span className={styles.needsYouTitle}>{task.title}</span>
      </div>
      <div className={styles.needsYouPrompt}>
        {task.projectName || t('bots_card_regular_chat')}
        {task.gitBranch ? ` · ${task.gitBranch}` : ''}
        {' · '}
        {t(isApprovalWait ? 'bots_home_waiting_approval_hint' : 'bots_home_waiting_input_hint')}
      </div>
      <div className={styles.needsYouFoot}>
        <button
          type="button"
          className={styles.inlineReplyBtn}
          onClick={() => jumpFromBotToSession(task.id, bot.id)}
        >
          {t(isApprovalWait ? 'bots_home_open_to_approve' : 'bots_home_open_to_respond')}
        </button>
      </div>
    </div>
  )
}

function UpNextSection({
  bot,
  upNext,
}: {
  bot: BotDetail
  upNext: BotUpNextSnapshot | undefined
}) {
  const t = useT()
  const snap = useBotsState()
  const startActions = useAsyncKeySet()
  const [lookStarting, setLookStarting] = useState(false)

  const openItems = useMemo(
    () => (upNext?.items ?? []).filter(item => item.status === 'open'),
    [upNext?.items],
  )
  const running = lookStarting || Boolean(upNext?.state.running)
  const lookOn = Boolean(bot.lookAround?.on)
  const manualFeedback = snap.manualLookFeedbackByBotId[bot.id]

  useEffect(() => {
    if (!snap.panelOpen || snap.panelMode !== 'bot-home' || !upNext) return
    const hasUnseen = openItems.some(item => item.createdAt > (upNext.state.seenAt || 0))
    if (hasUnseen) {
      void markBotUpNextSeen(bot.id)
    }
  }, [bot.id, snap.panelOpen, snap.panelMode, openItems.length, upNext?.state.seenAt])

  const handleStart = (suggestionId: string) => {
    return startActions.run(
      suggestionId,
      () => acceptBotSuggestion(bot.id, suggestionId),
      { onError: notifyBotPanelActionError },
    )
  }

  const handleTriggerLookNow = () => {
    if (lookStarting || running || bot.paused) return
    setLookStarting(true)
    void triggerBotLookNow(bot.id).finally(() => setLookStarting(false))
  }

  const handleStopLook = () => {
    setLookStarting(false)
    void stopBotLookRun(bot.id).catch(notifyBotPanelActionError)
  }

  const handleDismiss = (suggestionId: string) => {
    void dismissBotSuggestion(bot.id, suggestionId).catch(notifyBotPanelActionError)
  }

  return (
    <section className={styles.panelSection}>
      <div className={styles.panelSectionHead}>
        <div className={styles.upNextTitleRow}>
          <span className={styles.panelSectionTitle}>{t('bots_up_next_title')}</span>
          {openItems.length > 0 && (
            <span className={styles.upNextCountPill}>{openItems.length}</span>
          )}
        </div>

        <div className={styles.upNextHeadActions}>
          {!running && manualFeedback?.kind === 'up_to_date' && (
            <span className={styles.upNextTransientHint} role="status">
              {t('bots_up_next_manual_up_to_date')}
            </span>
          )}
          {running ? (
            <button
              type="button"
              className={styles.panelActionLink}
              onClick={handleStopLook}
            >
              <span className={styles.miniSpinRing} aria-hidden="true" />
              <span>{t('bots_up_next_running_stop')}</span>
            </button>
          ) : (
            <button
              type="button"
              className={styles.panelActionLink}
              disabled={bot.paused}
              onClick={handleTriggerLookNow}
            >
              <span>{t('bots_up_next_look_now')}</span>
            </button>
          )}
        </div>
      </div>

      {!running && manualFeedback?.kind === 'failed' && (
        <div className={styles.upNextManualNotice} role="status" data-up-next-manual-notice="failed">
          <span className={styles.upNextManualNoticeText}>
            {t(manualFeedback.timedOut ? 'bots_up_next_manual_timeout' : 'bots_up_next_manual_failed')}
          </span>
          <div className={styles.upNextManualNoticeActions}>
            <button
              type="button"
              className={styles.panelSubtleBtn}
              disabled={bot.paused}
              onClick={handleTriggerLookNow}
            >
              {t('bots_up_next_manual_retry')}
            </button>
            <button
              type="button"
              className={styles.panelMiniIconBtn}
              aria-label={t('bots_up_next_manual_close')}
              onClick={() => dismissBotManualLookFeedback(bot.id)}
            >
              <Icon name="row-close-x" size={12} />
            </button>
          </div>
        </div>
      )}

      {openItems.length === 0 ? (
        <div className={styles.panelQuietEmpty}>
          {t(lookOn ? 'bots_up_next_empty' : 'bots_up_next_empty_off')}
        </div>
      ) : (
        <div className={styles.panelStack}>
          {openItems.map(sug => {
            const isStarting = startActions.isPending(sug.id)
            return (
              <div key={sug.id} className={styles.suggestionCard} data-suggestion-id={sug.id}>
                <div className={styles.suggestionTitle}>{sug.title}</div>
                <div className={styles.suggestionWhy}>{sug.why}</div>
                {sug.link && (
                  <a
                    href={sug.link}
                    target="_blank"
                    rel="noreferrer"
                    className={styles.suggestionLink}
                  >
                    {sug.link}
                  </a>
                )}
                <div className={styles.suggestionActions}>
                  <button
                    type="button"
                    className={styles.inlineReplyBtn}
                    data-suggestion-action="start"
                    aria-busy={isStarting || undefined}
                    disabled={isStarting}
                    onClick={() => void handleStart(sug.id)}
                  >
                    <AsyncButtonContent busy={isStarting} busyLabel={t('bots_up_next_starting')}>
                      {t('bots_up_next_start')}
                    </AsyncButtonContent>
                  </button>
                  <button
                    type="button"
                    className={styles.panelSubtleBtn}
                    data-suggestion-action="dismiss"
                    disabled={isStarting}
                    onClick={() => handleDismiss(sug.id)}
                  >
                    {t('bots_up_next_dismiss')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function ledgerStatusDisplay(status: BotItemStatus): { labelKey: string; className: string } {
  switch (status) {
    case 'working':
      return { labelKey: 'bots_item_status_working', className: styles.ledgerStatusWorking }
    case 'waiting':
      return { labelKey: 'bots_item_status_waiting', className: styles.ledgerStatusWaiting }
    case 'planned':
      return { labelKey: 'bots_item_status_planned', className: styles.ledgerStatusPlanned }
    case 'needs_you':
      return { labelKey: 'bots_item_status_needs_you', className: styles.ledgerStatusNeedsYou }
    case 'canceled':
      return { labelKey: 'bots_item_status_canceled', className: styles.ledgerStatusDone }
    case 'done':
    default:
      return { labelKey: 'bots_item_status_done', className: styles.ledgerStatusDone }
  }
}

function BotItemsTabContent({
  bot,
  activity,
  tasks,
}: {
  bot: BotDetail
  activity: BotActivitySnapshot | undefined
  tasks: BotDispatchedSessionInfo[]
}) {
  const t = useT()
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const [addingItem, setAddingItem] = useState(false)
  const [newItemTitle, setNewItemTitle] = useState('')
  const [newItemSummary, setNewItemSummary] = useState('')
  const [showDoneItems, setShowDoneItems] = useState(false)
  const { busy: creatingItem, run: runCreateItem } = useAsyncFlag()

  const items = activity?.items ?? []

  const dispatchedLookup = useMemo(() => {
    const m = new Map<string, BotDispatchedSessionInfo>()
    for (const row of tasks) m.set(row.id, row)
    return m
  }, [tasks])

  const needsYouItems = activeNeedsYouItems(bot.id, snap)
  const coveredWaitingIds = useMemo(() => {
    const s = new Set<string>()
    for (const item of needsYouItems) {
      for (const sid of item.linkedSessionIds) s.add(sid)
    }
    return s
  }, [needsYouItems])
  const uncoveredWaitingTasks = tasks.filter(row => row.waiting && !coveredWaitingIds.has(row.id))

  const activeItems = items.filter(item =>
    item.status === 'working'
    || item.status === 'waiting'
    || item.status === 'planned'
    || (item.status === 'needs_you' && item.snoozedUntil && item.snoozedUntil > Date.now()),
  )
  const doneItems = items.filter(item => item.status === 'done' || item.status === 'canceled')

  const handleCreateItem = () => {
    const title = newItemTitle.trim()
    if (!title || creatingItem) return
    void runCreateItem(
      async () => {
        await upsertBotItem({
          botId: bot.id,
          title,
          summary: newItemSummary.trim(),
          status: 'planned',
        })
        setNewItemTitle('')
        setNewItemSummary('')
        setAddingItem(false)
      },
      { onError: notifyBotPanelActionError },
    )
  }

  const handleMarkItemDone = (item: BotItem) => {
    void upsertBotItem({
      botId: bot.id,
      id: item.id,
      status: 'done',
      question: null,
      snoozedUntil: null,
    }).catch(notifyBotPanelActionError)
  }

  return (
    <div className={styles.panelScrollBody}>
      {/* Section 1: Needs You */}
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHead}>
          <span className={styles.panelSectionTitle}>{t('bots_home_needs_you')}</span>
          {(needsYouItems.length + uncoveredWaitingTasks.length) > 0 && (
            <span className={styles.panelCountBadgeAttn}>
              {needsYouItems.length + uncoveredWaitingTasks.length}
            </span>
          )}
        </div>
        {needsYouItems.length === 0 && uncoveredWaitingTasks.length === 0 ? (
          <div className={styles.panelQuietEmpty}>{t('bots_home_needs_you_empty')}</div>
        ) : (
          <div className={styles.panelStack}>
            {needsYouItems.map(item => (
              <NeedsYouCard
                key={item.id}
                bot={bot}
                item={item}
                dispatchedLookup={dispatchedLookup}
              />
            ))}
            {uncoveredWaitingTasks.map(task => (
              <UncoveredWaitingSessionCard key={task.id} bot={bot} task={task} />
            ))}
          </div>
        )}
      </section>

      {/* Section 2: Proactive Daytime Up Next Suggestions */}
      <UpNextSection bot={bot} upNext={activity?.upNext} />

      {/* Section 2b: Bounded Quiet Follow-Up Checks */}
      <BotFollowupChecksSection
        bot={bot}
        followupChecks={activity?.followupChecks}
        onError={notifyBotPanelActionError}
      />

      {/* Section 3: Work Items Ledger */}
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHead}>
          <span className={styles.panelSectionTitle}>{t('bots_home_items_title')}</span>
          <button
            type="button"
            className={styles.panelActionLink}
            onClick={() => setAddingItem(v => !v)}
          >
            <Icon name="plus" size={12} />
            <span>{t('bots_home_items_new')}</span>
          </button>
        </div>

        {addingItem && (
          <div className={styles.inlineComposerBox}>
            <input
              type="text"
              className={styles.input}
              value={newItemTitle}
              disabled={creatingItem}
              placeholder={t('bots_home_item_title_placeholder')}
              onChange={e => setNewItemTitle(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  handleCreateItem()
                }
              }}
            />
            <input
              type="text"
              className={styles.input}
              value={newItemSummary}
              disabled={creatingItem}
              placeholder={t('bots_home_item_summary_placeholder')}
              onChange={e => setNewItemSummary(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault()
                  handleCreateItem()
                }
              }}
            />
            <div className={styles.inlineComposerActions}>
              <button
                type="button"
                className={styles.panelSubtleBtn}
                disabled={creatingItem}
                onClick={() => setAddingItem(false)}
              >
                {t('bots_create_cancel')}
              </button>
              <button
                type="button"
                className={styles.inlineReplyBtn}
                aria-busy={creatingItem || undefined}
                disabled={creatingItem || !newItemTitle.trim()}
                onClick={handleCreateItem}
              >
                <AsyncButtonContent busy={creatingItem} busyLabel={t('bots_home_item_adding')}>
                  {t('bots_home_item_add')}
                </AsyncButtonContent>
              </button>
            </div>
          </div>
        )}

        {activeItems.length === 0 && doneItems.length === 0 && !addingItem ? (
          <div className={styles.panelQuietEmpty}>{t('bots_home_items_empty')}</div>
        ) : (
          <div className={styles.panelStack}>
            {activeItems.map(item => {
              const lastNote = item.notes[item.notes.length - 1]
              const execution = item.purpose === 'execution' && item.status === 'working'
              const worker = execution && item.linkedSessionIds.length === 1
                ? activity?.trackedWorkers?.find(row => row.id === item.linkedSessionIds[0])
                : undefined
              const latest = worker?.status === 'working' ? worker.lastActivity : undefined
              const statusDisplay = ledgerStatusDisplay(item.status)
              return (
                <div key={item.id} className={styles.ledgerCard}>
                  <div className={styles.ledgerHead}>
                    <span
                      className={`${styles.ledgerStatusTag} ${statusDisplay.className}`}
                      data-item-status={item.status}
                    >
                      <span className={styles.ledgerStatusDot} aria-hidden="true" />
                      <span>{t(statusDisplay.labelKey)}</span>
                    </span>
                    <span className={styles.ledgerTitle}>{item.title}</span>
                    <div className={styles.ledgerHeadActions}>
                      <button
                        type="button"
                        className={`${styles.panelMiniIconBtn} ${styles.panelMiniIconBtnDone}`}
                        aria-label={t('bots_home_mark_done')}
                        onClick={() => handleMarkItemDone(item)}
                      >
                        <Icon name="check" size={12} />
                      </button>
                      <button
                        type="button"
                        className={styles.panelMiniIconBtn}
                        aria-label={t('bots_item_delete')}
                        onClick={() => void deleteBotItem(bot.id, item.id).catch(notifyBotPanelActionError)}
                      >
                        <Icon name="row-close-x" size={12} />
                      </button>
                    </div>
                  </div>

                  {item.summary && !execution && (
                    <div className={styles.ledgerSummary}>{item.summary}</div>
                  )}

                  {latest && (
                    <div className={styles.ledgerSubRow}>
                      <time dateTime={new Date(latest.at).toISOString()}>{formatSlotTime(latest.at, locale)}</time>
                      <span>{t(`bots_activity_${latest.kind}`)}</span>
                    </div>
                  )}

                  {lastNote && !execution && (
                    <div className={styles.ledgerNote}>
                      {lastNote.text}
                    </div>
                  )}

                  {item.linkedSessionIds.length > 0 && (
                    <div className={styles.panelChipRow}>
                      {item.linkedSessionIds.map(sid => {
                        const info = dispatchedLookup.get(sid)
                        const parsedSid = parseWorkerSessionKey(sid)
                        const remoteHostId = parsedSid.isRemote
                          ? parsedSid.hostId
                          : (info?.hostId && isRemoteWorkerHostId(info.hostId) ? info.hostId : null)
                        const hostLabel = remoteHostId ? (info?.hostName || remoteHostId) : null
                        return (
                          <button
                            key={sid}
                            type="button"
                            className={styles.sessionLinkChip}
                            onClick={() => jumpFromBotToSession(sid, bot.id, item)}
                          >
                            {hostLabel && (
                              <span>
                                {hostLabel}
                                {info?.remoteOffline ? ` (${t('bots_remote_host_offline')})` : ''}
                                {' · '}
                              </span>
                            )}
                            <span>{info?.projectName || t('bots_card_enter_session')}</span>
                            {info?.title && <span>· {info.title}</span>}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}

            {doneItems.length > 0 && (
              <div className={styles.doneDisclosure}>
                <button
                  type="button"
                  className={styles.doneDisclosureToggle}
                  onClick={() => setShowDoneItems(v => !v)}
                >
                  <span>{t('bots_home_items_done_group').replace('{count}', String(doneItems.length))}</span>
                </button>
                {showDoneItems && (
                  <div className={styles.panelStack}>
                    {doneItems.map(item => (
                      <div key={item.id} className={`${styles.ledgerCard} ${styles.ledgerCardDone}`}>
                        <div className={styles.ledgerHead}>
                          <span className={styles.ledgerDoneTag}>
                            {t(item.status === 'canceled' ? 'bots_item_status_canceled' : 'bots_item_status_done')}
                          </span>
                          <span className={styles.ledgerTitle}>{item.title}</span>
                          <button
                            type="button"
                            className={styles.panelMiniIconBtn}
                            aria-label={t('bots_item_delete')}
                            onClick={() => void deleteBotItem(bot.id, item.id).catch(notifyBotPanelActionError)}
                          >
                            <Icon name="row-close-x" size={12} />
                          </button>
                        </div>
                        {item.linkedAutomationIds.length > 0 && item.linkedSessionIds.map(sid => (
                          <button key={sid} type="button" className={styles.sessionLinkChip}
                            onClick={() => jumpFromBotToSession(sid, bot.id, item)}>
                            {t('bots_card_enter_session')}
                          </button>
                        ))}
                        {item.updatedAt > 0 && (
                          <span className={styles.panelMetaTime}>{formatRelativeShort(item.updatedAt, locale)}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}

function BotChatsTabContent({
  tasks,
  showBotOwner = false,
}: {
  tasks: BotDispatchedSessionInfo[]
  showBotOwner?: boolean
}) {
  const t = useT()
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'done'>('all')

  const normalizedQuery = query.trim().toLowerCase()
  const matchesText = (parts: Array<string | null | undefined>) => {
    if (!normalizedQuery) return true
    return parts.some(p => typeof p === 'string' && p.toLowerCase().includes(normalizedQuery))
  }

  const filteredDispatched = useMemo(() => {
    return tasks.filter(row => {
      const displayStatus = resolveDispatchedSessionDisplayStatus(row, snap)
      const isActiveRow =
        displayStatus === 'working'
        || displayStatus === 'waiting'
        || displayStatus === 'rate_waiting'
        || displayStatus === 'needs_you'
        || displayStatus === 'failed'
      if (statusFilter === 'active' && !isActiveRow) return false
      if (statusFilter === 'done' && isActiveRow) return false
      return matchesText([row.title, row.channelName, row.projectName, row.gitBranch, row.botName, row.hostName, row.hostId])
    })
  }, [tasks, statusFilter, normalizedQuery, snap])

  const groupedDispatched = useMemo(() => {
    const groups = new Map<string, BotDispatchedSessionInfo[]>()
    for (const row of filteredDispatched) {
      const key = row.channelName
        || (row.isAutomation && !row.projectName ? t('bots_chats_group_automations') : null)
        || row.projectName
        || t('bots_card_regular_chat')
      const list = groups.get(key) ?? []
      list.push(row)
      groups.set(key, list)
    }
    return Array.from(groups.entries())
  }, [filteredDispatched, t])

  return (
    <div className={styles.panelScrollBody}>
      <div className={styles.chatsFilterHeader}>
        <div className={styles.searchBox}>
          <Icon name="search" size={13} />
          <input
            type="text"
            className={styles.searchInput}
            value={query}
            placeholder={t('bots_chats_search_placeholder')}
            onChange={e => setQuery(e.target.value)}
          />
        </div>
        <div className={styles.filterPills}>
          {(['all', 'active', 'done'] as const).map(kind => (
            <button
              key={kind}
              type="button"
              className={`${styles.filterPill}${statusFilter === kind ? ` ${styles.filterPillActive}` : ''}`}
              onClick={() => setStatusFilter(kind)}
            >
              {t(`bots_chats_status_${kind}`)}
            </button>
          ))}
        </div>
      </div>

      {groupedDispatched.length === 0 ? (
        <div className={styles.panelQuietEmpty}>{t('bots_chats_empty')}</div>
      ) : (
        <div className={styles.panelStack}>
          {groupedDispatched.map(([groupName, rows]) => (
            <div key={groupName} className={styles.chatGroupBlock}>
              <div className={styles.chatGroupTitle}>{groupName}</div>
              <div className={styles.panelStackTight}>
                {rows.map(row => {
                  const linkedItem = findLinkedItemForDispatchedSession(row.id, snap)
                  const displayStatus = resolveDispatchedSessionDisplayStatus(row, snap)
                  const isRateWaiting = displayStatus === 'rate_waiting'
                  const statusLabel = displayStatus === 'waiting'
                    ? t('bots_card_status_waiting')
                    : displayStatus === 'needs_you'
                      ? t('bots_item_status_needs_you')
                      : isRateWaiting
                        ? t('bots_item_status_waiting')
                        : displayStatus === 'working'
                          ? t('bots_card_status_working')
                          : displayStatus === 'failed'
                            ? t('bots_card_status_failed')
                            : displayStatus === 'stopped'
                              ? t('bots_card_status_stopped')
                              : displayStatus === 'canceled'
                                ? t('bots_item_status_canceled')
                                : t('bots_card_status_done')
                  const statusCls = displayStatus === 'waiting' || displayStatus === 'needs_you' || isRateWaiting
                    ? styles.statusWaiting
                    : displayStatus === 'working'
                      ? styles.statusWorking
                      : displayStatus === 'failed'
                        ? styles.statusFailed
                        : styles.statusDone
                  const remoteHostLabel = row.hostId && isRemoteWorkerHostId(row.hostId)
                    ? `${row.hostName || row.hostId}${row.remoteOffline ? ` (${t('bots_remote_host_offline')})` : ''}`
                    : null
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className={styles.chatDirectoryRow}
                      onClick={() => jumpFromBotToSession(row.id, row.botId)}
                    >
                      <div className={styles.chatDirectoryMain}>
                        <span className={styles.chatDirectoryTitle}>{row.title}</span>
                        <span className={styles.chatDirectoryMeta}>
                          {remoteHostLabel ? `${remoteHostLabel} · ` : ''}
                          {showBotOwner ? `${row.botName} · ` : ''}
                          {row.gitBranch ? `${row.gitBranch} · ` : ''}
                          {isRateWaiting && linkedItem?.summary ? `${linkedItem.summary} · ` : ''}
                          {formatRelativeShort(row.updatedAt, locale)}
                        </span>
                      </div>
                      <span className={`${styles.statusBadge} ${statusCls}`}>{statusLabel}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function BotGroupItemsTabContent({ group }: { group: BotGroupSummary }) {
  const t = useT()
  const snap = useBotsState()
  const memberBots = useMemo(
    () => group.members.map(m => snap.bots.find(b => b.id === m.botId)).filter((b): b is BotDetail => Boolean(b)),
    [group.members, snap.bots],
  )
  const dispatchedLookup = useMemo(() => {
    const m = new Map<string, BotDispatchedSessionInfo>()
    for (const row of snap.dispatchedSessions) m.set(row.id, row)
    return m
  }, [snap.dispatchedSessions])

  const aggregatedNeedsYou = useMemo(() => {
    const out: Array<{ bot: BotDetail; item: BotItem }> = []
    for (const bot of memberBots) {
      for (const item of activeNeedsYouItems(bot.id, snap)) {
        out.push({ bot, item })
      }
    }
    return out
  }, [memberBots, snap])

  const aggregatedActiveItems = useMemo(() => {
    const out: Array<{ bot: BotDetail; item: BotItem }> = []
    for (const bot of memberBots) {
      const items = snap.activityByBotId[bot.id]?.items ?? []
      for (const item of items) {
        if (item.status === 'working' || item.status === 'waiting' || item.status === 'planned') {
          out.push({ bot, item })
        }
      }
    }
    return out.sort((a, b) => b.item.updatedAt - a.item.updatedAt)
  }, [memberBots, snap.activityByBotId])

  return (
    <div className={styles.panelScrollBody}>
      <section className={styles.panelSection}>
        <div className={styles.panelSectionHead}>
          <span className={styles.panelSectionTitle}>{t('bots_home_needs_you')}</span>
          {aggregatedNeedsYou.length > 0 && (
            <span className={styles.panelCountBadgeAttn}>{aggregatedNeedsYou.length}</span>
          )}
        </div>
        {aggregatedNeedsYou.length === 0 ? (
          <div className={styles.panelQuietEmpty}>{t('bots_home_needs_you_empty')}</div>
        ) : (
          <div className={styles.panelStack}>
            {aggregatedNeedsYou.map(({ bot, item }) => (
              <NeedsYouCard
                key={`${bot.id}:${item.id}`}
                bot={bot}
                item={item}
                dispatchedLookup={dispatchedLookup}
                showBotOwner
              />
            ))}
          </div>
        )}
      </section>

      <section className={styles.panelSection}>
        <div className={styles.panelSectionHead}>
          <span className={styles.panelSectionTitle}>{t('bots_home_items_title')}</span>
        </div>
        {aggregatedActiveItems.length === 0 ? (
          <div className={styles.panelQuietEmpty}>{t('bots_home_items_empty')}</div>
        ) : (
          <div className={styles.panelStack}>
            {aggregatedActiveItems.map(({ bot, item }) => (
              <div key={`${bot.id}:${item.id}`} className={styles.ledgerCard}>
                <div className={styles.ledgerHead}>
                  <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={18} />
                  <span className={styles.ledgerTitle}>{item.title}</span>
                  <span className={styles.ledgerDoneTag}>{bot.name}</span>
                </div>
                {item.summary && <div className={styles.ledgerSummary}>{item.summary}</div>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function BotGroupSettingsTabContent({ group }: { group: BotGroupSummary }) {
  const t = useT()
  const snap = useBotsState()
  const groupId = group.id
  const [name, setName] = useState(group.name)
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(group.avatarDataUrl ?? null)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [memberIds, setMemberIds] = useState<string[]>(() => group.members.map(m => m.botId))
  const [replyKind, setReplyKind] = useState<'all' | 'mentions' | 'bot'>(() => group.replyMode.kind)
  const [leadBotId, setLeadBotId] = useState<string>(() => (
    group.replyMode.kind === 'bot' ? group.replyMode.botId : (group.members[0]?.botId ?? '')
  ))
  const [membersExpanded, setMembersExpanded] = useState(false)

  const pendingPatchRef = useRef<Partial<Omit<BotGroupUpdateInput, 'id'>>>({})
  const patchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const microtaskPendingRef = useRef(false)
  const flightRef = useRef<Promise<unknown>>(Promise.resolve())
  const dirtySeqRef = useRef<Record<string, number>>({})
  const dirtyFieldsRef = useRef<Set<string>>(new Set())
  const focusedNameRef = useRef(false)
  const composingNameRef = useRef(false)

  const markDirty = (field: string) => {
    dirtyFieldsRef.current.add(field)
    dirtySeqRef.current[field] = (dirtySeqRef.current[field] ?? 0) + 1
  }

  const flushGroupPatch = () => {
    if (patchTimerRef.current !== null) {
      clearTimeout(patchTimerRef.current)
      patchTimerRef.current = null
    }
    const patch = pendingPatchRef.current
    const keys = Object.keys(patch)
    if (keys.length === 0) return
    pendingPatchRef.current = {}
    const seqSnapshot: Record<string, number> = {}
    for (const key of keys) {
      seqSnapshot[key] = dirtySeqRef.current[key] ?? 0
    }
    flightRef.current = flightRef.current
      .catch(() => {})
      .then(async () => {
        try {
          const updated = await updateBotGroupProfile({ id: groupId, ...patch })
          if (updated && patch.name === '' && !focusedNameRef.current) {
            setName(updated.name)
          }
        } catch (error: any) {
          ;(window as any).showToast?.(formatBotUserFacingError(error))
        } finally {
          for (const key of keys) {
            if ((dirtySeqRef.current[key] ?? 0) === seqSnapshot[key]) {
              dirtyFieldsRef.current.delete(key)
            }
          }
        }
      })
  }

  const queueGroupPatch = (
    patch: Partial<Omit<BotGroupUpdateInput, 'id'>>,
    mode: 'immediate' | 'short-debounce' | 'debounce' | 'hold',
  ) => {
    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch }
    if (mode === 'hold') return
    if (mode === 'immediate') {
      if (!microtaskPendingRef.current) {
        microtaskPendingRef.current = true
        queueMicrotask(() => {
          microtaskPendingRef.current = false
          flushGroupPatch()
        })
      }
      return
    }
    if (patchTimerRef.current !== null) clearTimeout(patchTimerRef.current)
    patchTimerRef.current = setTimeout(() => {
      patchTimerRef.current = null
      flushGroupPatch()
    }, mode === 'short-debounce' ? 180 : 350)
  }

  useEffect(() => {
    return () => {
      flushGroupPatch()
    }
  }, [])

  useEffect(() => {
    const canSync = (field: string) => !dirtyFieldsRef.current.has(field)
    if (canSync('name') && !focusedNameRef.current) setName(group.name)
    if (canSync('avatarDataUrl')) setAvatarDataUrl(group.avatarDataUrl ?? null)
    if (canSync('botIds')) setMemberIds(group.members.map(m => m.botId))
    if (canSync('replyMode')) {
      setReplyKind(group.replyMode.kind)
      setLeadBotId(group.replyMode.kind === 'bot' ? group.replyMode.botId : (group.members[0]?.botId ?? ''))
    }
  }, [group.updatedAt, group.name, group.avatarDataUrl])

  const selectedBots = useMemo(
    () => memberIds.map(id => snap.bots.find(b => b.id === id)).filter((b): b is BotDetail => Boolean(b)),
    [memberIds, snap.bots],
  )

  const buildReplyMode = (
    kind: 'all' | 'mentions' | 'bot',
    leadId: string,
    members: readonly string[],
  ): BotGroupReplyMode => {
    if (kind === 'mentions') return { kind: 'mentions' }
    if (kind === 'bot') {
      const effectiveLead = members.includes(leadId) ? leadId : (members[0] ?? '')
      if (effectiveLead) return { kind: 'bot', botId: effectiveLead }
    }
    return { kind: 'all' }
  }

  const toggleMember = (targetBotId: string) => {
    let nextMembers: string[]
    if (memberIds.includes(targetBotId)) {
      if (memberIds.length <= BOT_GROUP_MEMBER_MIN) return
      nextMembers = memberIds.filter(id => id !== targetBotId)
    } else {
      nextMembers = [...memberIds, targetBotId]
    }
    const nextLead = nextMembers.includes(leadBotId) ? leadBotId : (nextMembers[0] ?? '')
    const nextReplyMode = buildReplyMode(replyKind, nextLead, nextMembers)
    setMemberIds(nextMembers)
    setLeadBotId(nextLead)
    markDirty('botIds')
    markDirty('replyMode')
    queueGroupPatch({ botIds: nextMembers, replyMode: nextReplyMode }, 'immediate')
  }

  const commitReplySelection = (nextKind: 'all' | 'mentions' | 'bot', nextLead = leadBotId) => {
    setReplyKind(nextKind)
    setLeadBotId(nextLead)
    const nextReplyMode = buildReplyMode(nextKind, nextLead, memberIds)
    markDirty('replyMode')
    queueGroupPatch({ replyMode: nextReplyMode }, 'immediate')
  }

  const activeLeadBot = selectedBots.find(b => b.id === leadBotId) ?? selectedBots[0] ?? null

  return (
    <div className={styles.panelScrollBody}>
      <div className={styles.configSections}>
        <section className={styles.configGroup}>
          <div className={styles.field}>
            <div className={styles.labelWithInfo}>
              <label className={styles.label} htmlFor={`bot-group-name-${group.id}`}>{t('bots_group_name_short')}</label>
              <FieldInfoButton
                label={t('bots_group_name_short')}
                infoKey="group-name-info"
                items={[t('bots_group_name_info')]}
              />
            </div>
            <div className={styles.identityHeroRow}>
              <button
                type="button"
                className={`${styles.identityAvatarBtn}${appearanceOpen ? ` ${styles.identityAvatarBtnOpen}` : ''}`}
                data-bot-group-appearance-toggle="true"
                aria-expanded={appearanceOpen}
                aria-label={avatarDataUrl ? t('bots_avatar_change') : t('bots_avatar_upload')}
                onClick={() => setAppearanceOpen(prev => !prev)}
              >
                <BotGroupAvatar
                  members={selectedBots.length > 0 ? selectedBots : group.memberSnapshots}
                  avatarUrl={avatarDataUrl}
                  size={26}
                />
                <span className={styles.identityAvatarEditBadge} aria-hidden="true">
                  <Icon name="edit" size={10} />
                </span>
              </button>
              <input
                id={`bot-group-name-${group.id}`}
                type="text"
                className={styles.input}
                value={name}
                placeholder={t('bots_group_name_placeholder')}
                onFocus={() => { focusedNameRef.current = true }}
                onCompositionStart={() => { composingNameRef.current = true }}
                onCompositionEnd={e => {
                  composingNameRef.current = false
                  markDirty('name')
                  queueGroupPatch({ name: e.currentTarget.value.trim() }, 'debounce')
                }}
                onChange={e => {
                  const nextVal = e.target.value
                  setName(nextVal)
                  markDirty('name')
                  queueGroupPatch({ name: nextVal.trim() }, composingNameRef.current ? 'hold' : 'debounce')
                }}
                onBlur={() => {
                  focusedNameRef.current = false
                  composingNameRef.current = false
                  flushGroupPatch()
                }}
              />
            </div>

            {appearanceOpen ? (
              <div className={styles.appearancePopoverWrap}>
                <BotGroupAvatarPicker
                  key={group.id}
                  compact
                  members={selectedBots.length > 0 ? selectedBots : group.memberSnapshots}
                  avatarDataUrl={avatarDataUrl}
                  onAvatarChange={nextAvatar => {
                    setAvatarDataUrl(nextAvatar)
                    markDirty('avatarDataUrl')
                    queueGroupPatch(
                      { avatarDataUrl: nextAvatar },
                      nextAvatar === null ? 'immediate' : 'short-debounce',
                    )
                  }}
                />
                <div className={styles.appearanceDoneRow}>
                  <button
                    type="button"
                    className={styles.panelLinkBtn}
                    onClick={() => setAppearanceOpen(false)}
                  >
                    {t('bots_config_done')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className={styles.field}>
            <div className={styles.fieldHeadRow}>
              <div className={styles.labelWithInfo}>
                <span className={styles.label}>
                  {t('bots_group_members_short')} · {t('bots_group_members_selected').replace('{count}', String(memberIds.length))}
                </span>
                <FieldInfoButton
                  label={t('bots_group_members_short')}
                  infoKey="group-members-info"
                  items={[t('bots_group_members_info')]}
                />
              </div>
              {membersExpanded ? (
                <button
                  type="button"
                  className={styles.panelLinkBtn}
                  data-bot-group-members-toggle="true"
                  aria-expanded="true"
                  onClick={() => setMembersExpanded(false)}
                >
                  {t('bots_config_done')}
                </button>
              ) : null}
            </div>

            {membersExpanded ? (
              <div className={styles.panelStackTight}>
                {snap.bots.map(bot => {
                  const checked = memberIds.includes(bot.id)
                  const lockedMin = checked && memberIds.length <= BOT_GROUP_MEMBER_MIN
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      aria-pressed={checked}
                      disabled={lockedMin}
                      className={`${styles.groupMemberOptionCompact}${checked ? ` ${styles.groupMemberOptionActive}` : ''}`}
                      onClick={() => toggleMember(bot.id)}
                    >
                      <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={20} />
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
            ) : (
              <div className={styles.configMemberChipRow}>
                {selectedBots.map(bot => (
                  <span key={bot.id} className={styles.groupMemberChip}>
                    <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={18} />
                    <span className={styles.groupMemberChipName}>{bot.name}</span>
                  </span>
                ))}
                <button
                  type="button"
                  className={styles.skillAddChip}
                  data-bot-group-members-toggle="true"
                  aria-expanded="false"
                  onClick={() => setMembersExpanded(true)}
                >
                  <Icon name="plus" size={11} />
                  <span>{t('bots_group_members_manage')}</span>
                </button>
              </div>
            )}
          </div>

          <div className={styles.field}>
            <div className={styles.labelWithInfo}>
              <span className={styles.label}>{t('bots_group_reply_mode_label')}</span>
              <FieldInfoButton
                label={t('bots_group_reply_mode_label')}
                infoKey="group-reply-mode-info"
                items={[
                  {
                    title: t('bots_group_reply_option_lead'),
                    body: t('bots_group_reply_lead_desc').replace('{name}', activeLeadBot?.name ?? 'Bot'),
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

            <div className={styles.groupReplyRow}>
              <DropdownSelect
                triggerId="bots-group-reply-mode-trigger"
                ariaLabel={t('bots_group_reply_mode_label')}
                block
                value={replyKind}
                items={[
                  ...(selectedBots.length > 0
                    ? [{ value: 'bot', label: t('bots_group_reply_option_lead') }]
                    : []),
                  { value: 'all', label: t('bots_group_reply_all') },
                  { value: 'mentions', label: t('bots_group_reply_mentions') },
                ]}
                onChange={val => commitReplySelection(val as 'all' | 'mentions' | 'bot')}
              />

              {replyKind === 'bot' && selectedBots.length > 0 ? (
                <DropdownSelect
                  triggerId="bots-group-lead-bot-trigger"
                  ariaLabel={t('bots_group_reply_lead_picker')}
                  block
                  value={memberIds.includes(leadBotId) ? leadBotId : selectedBots[0]!.id}
                  items={selectedBots.map(b => ({
                    value: b.id,
                    label: b.name,
                    leading: <BotAvatar tone={b.tone} glyph={b.glyph} avatarUrl={b.avatarDataUrl} size={15} />,
                  }))}
                  onChange={val => commitReplySelection('bot', val)}
                />
              ) : null}
            </div>
          </div>
        </section>

        <div className={styles.panelFooterActions}>
          <button
            type="button"
            className={styles.dangerBtn}
            data-bot-group-dissolve={group.id}
            onClick={() => void confirmAndDissolveBotGroup(group)}
          >
            <Icon name="trash" size={14} />
            <span>{t('bots_group_dissolve')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

export function BotRightPanel() {
  const snap = useBotsState()
  const activeGroup = snap.subMode === 'group' ? findBotGroupById(snap.activeGroupId) : null
  const currentSessionId = typeof window !== 'undefined' ? ((window as any).currentSessionId as string | undefined) : undefined
  const activeBot = findBotById(snap.activeBotId) ?? findBotByHomeSessionId(currentSessionId) ?? snap.bots[0] ?? null

  useEffect(() => {
    if (activeGroup) {
      for (const m of activeGroup.members) {
        if (!snap.activityByBotId[m.botId]) {
          void refreshBotActivity(m.botId)
        }
      }
      return
    }
    if (activeBot && !snap.activityByBotId[activeBot.id]) {
      void refreshBotActivity(activeBot.id)
    }
  }, [activeBot?.id, activeGroup?.id])

  if (activeGroup) {
    const memberSet = new Set(activeGroup.members.map(m => m.botId))
    const groupTasks = snap.dispatchedSessions.filter(item => memberSet.has(item.botId))
    const room = snap.roomsByGroupId[activeGroup.id]
    const running = activeGroup.workingBotIds.length > 0
      || Boolean(room?.messages.some(m => m.turns.some(tr => tr.status === 'queued' || tr.status === 'streaming')))
    return (
      <div key={`group:${activeGroup.id}`} className={styles.rightPanelRoot}>
        <BotGroupPanelHeader group={activeGroup} running={running} />
        {snap.panelMode === 'bot-persona' || snap.settingsOpenInPanel ? (
          <BotGroupSettingsTabContent key={activeGroup.id} group={activeGroup} />
        ) : snap.panelMode === 'bot-chats' ? (
          <BotChatsTabContent key={`group:${activeGroup.id}`} tasks={groupTasks} showBotOwner />
        ) : (
          <BotGroupItemsTabContent key={activeGroup.id} group={activeGroup} />
        )}
      </div>
    )
  }

  if (!activeBot) return null

  const activity = snap.activityByBotId[activeBot.id]
  const tasks = snap.dispatchedSessions.filter(item => item.botId === activeBot.id)
  const metrics = computeBotMetrics(activeBot, snap)

  return (
    <div key={`bot:${activeBot.id}`} className={styles.rightPanelRoot}>
      <BotPanelHeader
        bot={activeBot}
        working={metrics.workingCount > 0}
      />

      {snap.panelMode === 'bot-persona' || snap.settingsOpenInPanel ? (
        <BotPersonaTabContent key={activeBot.id} bot={activeBot} />
      ) : snap.panelMode === 'bot-chats' ? (
        <BotChatsTabContent key={`bot:${activeBot.id}`} tasks={tasks} />
      ) : (
        <BotItemsTabContent key={activeBot.id} bot={activeBot} activity={activity} tasks={tasks} />
      )}
    </div>
  )
}
