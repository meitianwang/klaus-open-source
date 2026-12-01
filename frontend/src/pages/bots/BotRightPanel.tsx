import { useEffect, useMemo, useState } from 'react'
import { DropdownSelect, StatusDotIndicator } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import {
  BOT_GROUP_MEMBER_MIN,
  BOT_LOOK_AROUND_CADENCES,
  BOT_TIDY_UP_CADENCES,
  DEFAULT_BOT_LOOK_AROUND,
  DEFAULT_BOT_TIDY_UP,
  type BotActivitySnapshot,
  type BotAutonomy,
  type BotDetail,
  type BotGlyph,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotItem,
  type BotItemStatus,
  type BotLookAroundCadence,
  type BotMemorySnapshot,
  type BotTidyUpCadence,
  type BotTone,
  type BotUpNextSnapshot,
} from '../../../../shared/bots'
import { BotAppearancePicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import {
  BotWorkerModelPicker,
  parseBotWorkerModelDraft,
  resolveBotWorkerModelDraft,
  type BotWorkerModelDraft,
} from './BotWorkerModelPicker'
import {
  acceptBotSuggestion,
  activeNeedsYouItems,
  computeBotMetrics,
  deleteBotGroupRoom,
  deleteBotItem,
  deleteBotProfile,
  dismissBotSuggestion,
  findBotByHomeSessionId,
  findBotById,
  findBotGroupById,
  findLinkedItemForDispatchedSession,
  jumpFromBotToSession,
  markBotUpNextSeen,
  refreshBotActivity,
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

  return (
    <div className={styles.panelStickyHeader}>
      <div className={styles.panelHeaderLeft}>
        <BotGroupAvatar members={group.memberSnapshots} size={22} />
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
            onClick={() => void stopBotGroupExecution(group.id)}
          >
            <span>{t('bots_group_stop')}</span>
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

function BotPersonaTabContent({ bot }: { bot: BotDetail }) {
  const t = useT()
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const initialLook = bot.lookAround ?? DEFAULT_BOT_LOOK_AROUND
  const initialTidy = bot.tidyUp ?? DEFAULT_BOT_TIDY_UP
  const [name, setName] = useState(bot.name)
  const [description, setDescription] = useState(bot.description)
  const [tone, setTone] = useState<BotTone>(bot.tone)
  const [glyph, setGlyph] = useState<BotGlyph>(bot.glyph)
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(bot.avatarDataUrl ?? null)
  const [soulMarkdown, setSoulMarkdown] = useState(bot.soulMarkdown)
  const [autonomy, setAutonomy] = useState<BotAutonomy>(bot.autonomy)
  const [workerModelDraft, setWorkerModelDraft] = useState<BotWorkerModelDraft>(() =>
    parseBotWorkerModelDraft(bot.workerModel),
  )
  const [skills, setSkills] = useState<string[]>(bot.skills)
  const [skillDraft, setSkillDraft] = useState('')
  const [lookOn, setLookOn] = useState<boolean>(Boolean(initialLook.on))
  const [lookEvery, setLookEvery] = useState<BotLookAroundCadence>(initialLook.every)
  const [lookWeekdaysOnly, setLookWeekdaysOnly] = useState<boolean>(Boolean(initialLook.weekdaysOnly))
  const [lookFocus, setLookFocus] = useState<string>(initialLook.focus ?? '')
  const [tidyOn, setTidyOn] = useState<boolean>(Boolean(initialTidy.on))
  const [tidyEvery, setTidyEvery] = useState<BotTidyUpCadence>(initialTidy.every)
  const [tidyBusy, setTidyBusy] = useState(false)
  const [memoryMarkdown, setMemoryMarkdown] = useState('')
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const liveTidyState = snap.activityByBotId[bot.id]?.tidyUp
  const tidyRunning = tidyBusy || Boolean(liveTidyState?.running)

  useEffect(() => {
    const nextLook = bot.lookAround ?? DEFAULT_BOT_LOOK_AROUND
    const nextTidy = bot.tidyUp ?? DEFAULT_BOT_TIDY_UP
    setName(bot.name)
    setDescription(bot.description)
    setTone(bot.tone)
    setGlyph(bot.glyph)
    setAvatarDataUrl(bot.avatarDataUrl ?? null)
    setSoulMarkdown(bot.soulMarkdown)
    setAutonomy(bot.autonomy)
    setWorkerModelDraft(parseBotWorkerModelDraft(bot.workerModel))
    setSkills(bot.skills)
    setLookOn(Boolean(nextLook.on))
    setLookEvery(nextLook.every)
    setLookWeekdaysOnly(Boolean(nextLook.weekdaysOnly))
    setLookFocus(nextLook.focus ?? '')
    setTidyOn(Boolean(nextTidy.on))
    setTidyEvery(nextTidy.every)
    setConfirmDelete(false)
    setSavedFlash(false)
    let cancelled = false
    window.klaus?.bots?.readMemory({ id: bot.id }).then((mem: BotMemorySnapshot) => {
      if (!cancelled) setMemoryMarkdown(mem.memoryMarkdown)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [bot.id, bot.updatedAt])

  const handleAddSkill = () => {
    const nextSkill = skillDraft.trim()
    if (!nextSkill) return
    if (!skills.includes(nextSkill)) {
      setSkills(prev => [...prev, nextSkill])
    }
    setSkillDraft('')
  }

  const handleRemoveSkill = (skill: string) => {
    setSkills(prev => prev.filter(s => s !== skill))
  }

  const handleSave = async () => {
    if (saving || !name.trim()) return
    const resolvedWorkerModel = resolveBotWorkerModelDraft(workerModelDraft)
    if (!resolvedWorkerModel.ok) {
      ;(window as any).showToast?.(t('bots_worker_model_pick_required'))
      return
    }
    setSaving(true)
    try {
      const initialAvatar = bot.avatarDataUrl ?? null
      await updateBotProfile({
        id: bot.id,
        name: name.trim(),
        description: description.trim(),
        tone,
        glyph,
        ...(avatarDataUrl !== initialAvatar ? { avatarDataUrl } : {}),
        soulMarkdown,
        autonomy,
        workerModel: resolvedWorkerModel.value,
        skills,
        lookAround: {
          on: lookOn,
          every: lookEvery,
          weekdaysOnly: lookWeekdaysOnly,
          focus: lookFocus.trim(),
        },
        tidyUp: {
          on: tidyOn,
          every: tidyEvery,
        },
      })
      if (window.klaus?.bots?.writeMemory) {
        await window.klaus.bots.writeMemory({ id: bot.id, memoryMarkdown })
      }
      setSavedFlash(true)
      setTimeout(() => setSavedFlash(false), 1800)
    } catch (error: any) {
      ;(window as any).showToast?.(error?.message || String(error))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    await deleteBotProfile(bot.id)
  }

  return (
    <div className={styles.panelScrollBody}>
      <div className={styles.panelSection}>
        <div className={styles.field}>
          <label className={styles.label}>{t('bots_create_name_label')}</label>
          <input
            type="text"
            className={styles.input}
            value={name}
            placeholder={t('bots_create_name_placeholder')}
            onChange={e => setName(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <span className={styles.label}>{t('bots_create_color_label')}</span>
          <BotAppearancePicker
            key={bot.id}
            compact
            tone={tone}
            glyph={glyph}
            avatarDataUrl={avatarDataUrl}
            onToneChange={setTone}
            onGlyphChange={setGlyph}
            onAvatarChange={setAvatarDataUrl}
            disabled={saving}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label}>{t('bots_create_desc_label')}</label>
          <input
            type="text"
            className={styles.input}
            value={description}
            placeholder={t('bots_create_desc_placeholder')}
            onChange={e => setDescription(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHeadRow}>
            <label className={styles.label}>{t('bots_create_soul_label')}</label>
            <button
              type="button"
              className={styles.panelLinkBtn}
              onClick={() => openBotFileInWorkspace(bot, 'SOUL.md')}
            >
              <Icon name="workspace" size={12} />
              <span>{t('bots_settings_open_file')}</span>
            </button>
          </div>
          <textarea
            className={styles.textareaCompact}
            value={soulMarkdown}
            onChange={e => setSoulMarkdown(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <span className={styles.label}>{t('bots_create_autonomy_label')}</span>
          <div className={styles.autonomyStack}>
            <button
              type="button"
              className={`${styles.autonomyOption}${autonomy === 'ask' ? ` ${styles.autonomyOptionActive}` : ''}`}
              onClick={() => setAutonomy('ask')}
            >
              <span className={styles.autonomyTitle}>{t('bots_autonomy_ask')}</span>
              <span className={styles.autonomyDesc}>{t('bots_autonomy_ask_desc')}</span>
            </button>
            <button
              type="button"
              className={`${styles.autonomyOption}${autonomy === 'auto' ? ` ${styles.autonomyOptionActive}` : ''}`}
              onClick={() => setAutonomy('auto')}
            >
              <span className={styles.autonomyTitle}>{t('bots_autonomy_auto')}</span>
              <span className={styles.autonomyDesc}>{t('bots_autonomy_auto_desc')}</span>
            </button>
          </div>
        </div>

        <BotWorkerModelPicker
          idPrefix="bots-settings-worker-model"
          compact
          draft={workerModelDraft}
          onChange={setWorkerModelDraft}
          disabled={saving}
        />

        <div className={styles.lookSettingsCard}>
          <div className={styles.lookSettingsHead}>
            <div>
              <div className={styles.label}>{t('bots_look_settings_title')}</div>
              <div className={styles.hint}>{t('bots_look_settings_desc')}</div>
            </div>
            <label className={styles.lookSwitchWrap}>
              <input
                type="checkbox"
                checked={lookOn}
                aria-label={t('bots_look_enable_label')}
                onChange={e => setLookOn(e.target.checked)}
              />
              <span>{t('bots_look_enable_label')}</span>
            </label>
          </div>

          {lookOn && (
            <div className={styles.lookSettingsFields}>
              <div className={styles.field}>
                <label id="bots-look-cadence-label" className={styles.label} htmlFor="bots-look-cadence-trigger">{t('bots_look_cadence_label')}</label>
                <DropdownSelect
                  triggerId="bots-look-cadence-trigger"
                  ariaLabelledBy="bots-look-cadence-label"
                  block
                  value={lookEvery}
                  items={BOT_LOOK_AROUND_CADENCES.map(cad => ({
                    value: cad,
                    label: t(cadenceLabelKey(cad)),
                  }))}
                  onChange={val => setLookEvery(val as BotLookAroundCadence)}
                />
              </div>

              <label className={styles.lookCheckboxRow}>
                <input
                  type="checkbox"
                  checked={lookWeekdaysOnly}
                  onChange={e => setLookWeekdaysOnly(e.target.checked)}
                />
                <span>{t('bots_look_weekdays_only')}</span>
              </label>

              <div className={styles.field}>
                <label className={styles.label}>{t('bots_look_focus_label')}</label>
                <input
                  type="text"
                  className={styles.input}
                  value={lookFocus}
                  placeholder={t('bots_look_focus_placeholder')}
                  onChange={e => setLookFocus(e.target.value)}
                />
              </div>
            </div>
          )}
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHeadRow}>
            <label className={styles.label}>{t('bots_settings_memory_label')}</label>
            <button
              type="button"
              className={styles.panelLinkBtn}
              onClick={() => openBotFileInWorkspace(bot, 'MEMORY.md')}
            >
              <Icon name="workspace" size={12} />
              <span>{t('bots_settings_open_file')}</span>
            </button>
          </div>
          <span className={styles.hint}>{t('bots_settings_memory_desc')}</span>
          <textarea
            className={styles.textareaCompact}
            value={memoryMarkdown}
            placeholder={t('bots_settings_memory_placeholder')}
            onChange={e => setMemoryMarkdown(e.target.value)}
          />
        </div>

        <div className={styles.lookSettingsCard} data-bot-tidy-card={bot.id}>
          <div className={styles.lookSettingsHead}>
            <div>
              <div className={styles.label}>{t('bots_tidy_settings_title')}</div>
              <div className={styles.hint}>{t('bots_tidy_settings_desc')}</div>
            </div>
            <label className={styles.lookSwitchWrap}>
              <input
                type="checkbox"
                checked={tidyOn}
                aria-label={t('bots_tidy_enable_label')}
                onChange={e => setTidyOn(e.target.checked)}
              />
              <span>{t('bots_tidy_enable_label')}</span>
            </label>
          </div>

          {tidyOn && (
            <div className={styles.lookSettingsFields}>
              <div className={styles.field}>
                <label id="bots-tidy-cadence-label" className={styles.label} htmlFor="bots-tidy-cadence-trigger">{t('bots_tidy_cadence_label')}</label>
                <DropdownSelect
                  triggerId="bots-tidy-cadence-trigger"
                  ariaLabelledBy="bots-tidy-cadence-label"
                  block
                  value={tidyEvery}
                  items={BOT_TIDY_UP_CADENCES.map(cad => ({
                    value: cad,
                    label: t(tidyCadenceLabelKey(cad)),
                  }))}
                  onChange={val => setTidyEvery(val as BotTidyUpCadence)}
                />
              </div>
            </div>
          )}

          <div className={styles.needsYouFoot}>
            <button
              type="button"
              className={styles.panelSubtleBtn}
              data-bot-tidy-action={tidyRunning ? 'stop' : 'run'}
              onClick={() => {
                if (tidyRunning) {
                  void stopBotMemoryTidyRun(bot.id).finally(() => setTidyBusy(false))
                  return
                }
                setTidyBusy(true)
                void triggerBotMemoryTidyNow(bot.id)
                  .then(mem => {
                    if (mem?.memoryMarkdown !== undefined) setMemoryMarkdown(mem.memoryMarkdown)
                  })
                  .catch(() => {})
                  .finally(() => setTidyBusy(false))
              }}
            >
              {tidyRunning ? t('bots_tidy_stop') : t('bots_tidy_run_now')}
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

        <div className={styles.field}>
          <span className={styles.label}>{t('bots_conn_skills_title')}</span>
          <span className={styles.hint}>{t('bots_conn_skills_desc')}</span>
          <div className={styles.inlineReplyRow}>
            <input
              type="text"
              className={styles.inlineReplyInput}
              value={skillDraft}
              placeholder={t('bots_conn_skills_placeholder')}
              onChange={e => setSkillDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleAddSkill()
                }
              }}
            />
            <button
              type="button"
              className={styles.panelSubtleBtn}
              disabled={!skillDraft.trim()}
              onClick={handleAddSkill}
            >
              {t('bots_conn_skills_add')}
            </button>
          </div>
          {skills.length === 0 ? (
            <div className={styles.panelQuietEmpty}>{t('bots_conn_skills_empty')}</div>
          ) : (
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
            </div>
          )}
        </div>

        <div className={styles.formActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={saving || !name.trim()}
            onClick={() => void handleSave()}
          >
            {savedFlash ? t('bots_settings_saved') : t('bots_settings_save')}
          </button>
        </div>
      </div>

      <div className={styles.dangerCardCompact}>
        <div>
          <div className={styles.autonomyTitle}>{t('bots_settings_delete_zone')}</div>
          <div className={styles.autonomyDesc}>{t('bots_settings_delete_desc')}</div>
        </div>
        <button
          type="button"
          className={`${styles.dangerBtn}${confirmDelete ? ` ${styles.dangerBtnConfirm}` : ''}`}
          onClick={() => void handleDelete()}
        >
          {confirmDelete ? t('bots_settings_delete_confirm') : t('bots_settings_delete_btn')}
        </button>
      </div>
    </div>
  )
}

function NeedsYouCard({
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
  const [reply, setReply] = useState('')
  const [sending, setSending] = useState(false)
  const linkedSessionId = item.linkedSessionIds[0] ?? null
  const linkedInfo = linkedSessionId ? dispatchedLookup.get(linkedSessionId) : undefined

  const handleReplyAndContinue = async () => {
    const trimmed = reply.trim()
    if (!trimmed || sending) return
    setSending(true)
    try {
      await upsertBotItem({
        botId: bot.id,
        id: item.id,
        status: 'working',
        question: null,
        snoozedUntil: null,
        note: trimmed,
        noteRole: 'user',
      })
      const targetSessionId = linkedSessionId || bot.homeSessionId
      if (targetSessionId && window.klaus?.chat?.send) {
        const messageText = linkedSessionId
          ? trimmed
          : `[Re: ${item.title}] ${trimmed}`
        await window.klaus.chat.send(targetSessionId, messageText)
      }
      setReply('')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className={styles.needsYouCard}>
      <div className={styles.needsYouHead}>
        {showBotOwner && <BotAvatar tone={bot.tone} glyph={bot.glyph} avatarUrl={bot.avatarDataUrl} size={16} />}
        <span className={styles.needsYouBadge}>{t('bots_item_status_needs_you')}</span>
        <span className={styles.needsYouTitle}>{item.title}</span>
        {item.updatedAt > 0 && (
          <span className={styles.panelMetaTime}>{formatRelativeShort(item.updatedAt, locale)}</span>
        )}
      </div>

      {(item.question || item.summary) && (
        <div className={styles.needsYouPrompt}>{item.question || item.summary}</div>
      )}

      {linkedInfo && (
        <div className={styles.panelChipRow}>
          <button
            type="button"
            className={styles.sessionLinkChip}
            onClick={() => jumpFromBotToSession(linkedInfo.id, bot.id)}
          >
            <span>{linkedInfo.projectName || t('bots_card_regular_chat')}</span>
            <span>· {linkedInfo.title}</span>
          </button>
        </div>
      )}

      <div className={styles.inlineReplyRow}>
        <input
          type="text"
          className={styles.inlineReplyInput}
          value={reply}
          placeholder={t('bots_home_reply_placeholder')}
          onChange={e => setReply(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleReplyAndContinue()
            }
          }}
        />
        <button
          type="button"
          className={styles.inlineReplyBtn}
          disabled={!reply.trim() || sending}
          onClick={() => void handleReplyAndContinue()}
        >
          {t('bots_home_reply_send')}
        </button>
      </div>

      <div className={styles.needsYouFoot}>
        {linkedSessionId && (
          <button
            type="button"
            className={styles.panelSubtleBtn}
            onClick={() => jumpFromBotToSession(linkedSessionId, bot.id)}
          >
            {t('bots_card_enter_session')}
          </button>
        )}
        <button
          type="button"
          className={styles.panelSubtleBtn}
          onClick={() => void upsertBotItem({ botId: bot.id, id: item.id, snoozedUntil: Date.now() + 3600_000 })}
        >
          {t('bots_home_snooze')}
        </button>
        <button
          type="button"
          className={styles.panelSubtleBtn}
          onClick={() => void upsertBotItem({ botId: bot.id, id: item.id, status: 'done', snoozedUntil: null })}
        >
          {t('bots_home_mark_done')}
        </button>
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
  const [reply, setReply] = useState('')
  const [sending, setSending] = useState(false)

  const handleSend = async () => {
    const trimmed = reply.trim()
    if (!trimmed || sending || !window.klaus?.chat?.send) return
    setSending(true)
    try {
      await window.klaus.chat.send(task.id, trimmed)
      setReply('')
    } finally {
      setSending(false)
    }
  }

  return (
    <div className={styles.needsYouCard}>
      <div className={styles.needsYouHead}>
        <span className={styles.needsYouBadge}>{t('bots_card_status_waiting')}</span>
        <span className={styles.needsYouTitle}>{task.title}</span>
      </div>
      <div className={styles.needsYouPrompt}>
        {task.projectName || t('bots_card_regular_chat')}
        {task.gitBranch ? ` · ${task.gitBranch}` : ''}
      </div>
      <div className={styles.inlineReplyRow}>
        <input
          type="text"
          className={styles.inlineReplyInput}
          value={reply}
          placeholder={t('bots_home_reply_placeholder')}
          onChange={e => setReply(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleSend()
            }
          }}
        />
        <button
          type="button"
          className={styles.inlineReplyBtn}
          disabled={!reply.trim() || sending}
          onClick={() => void handleSend()}
        >
          {t('bots_home_reply_send')}
        </button>
      </div>
      <div className={styles.needsYouFoot}>
        <button
          type="button"
          className={styles.panelSubtleBtn}
          onClick={() => jumpFromBotToSession(task.id, bot.id)}
        >
          {t('bots_card_enter_session')}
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
  const locale = currentLocaleKind()
  const snap = useBotsState()
  const [actingId, setActingId] = useState<string | null>(null)

  const openItems = useMemo(
    () => (upNext?.items ?? []).filter(item => item.status === 'open'),
    [upNext?.items],
  )
  const running = Boolean(upNext?.state.running)
  const lastRunAt = upNext?.state.lastLookedAt ?? null
  const nextSlotAt = upNext?.state.nextAt ?? null
  const lookOn = Boolean(bot.lookAround?.on)

  useEffect(() => {
    if (!snap.panelOpen || snap.panelMode !== 'bot-home' || !upNext) return
    const hasUnseen = openItems.some(item => item.createdAt > (upNext.state.seenAt || 0))
    if (hasUnseen) {
      void markBotUpNextSeen(bot.id)
    }
  }, [bot.id, snap.panelOpen, snap.panelMode, openItems.length, upNext?.state.seenAt])

  const handleStart = async (suggestionId: string) => {
    if (actingId) return
    setActingId(suggestionId)
    try {
      await acceptBotSuggestion(bot.id, suggestionId)
    } finally {
      setActingId(null)
    }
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

        {running ? (
          <button
            type="button"
            className={styles.panelActionLink}
            onClick={() => void stopBotLookRun(bot.id)}
          >
            <span className={styles.miniSpinRing} aria-hidden="true" />
            <span>{t('bots_up_next_stop')}</span>
          </button>
        ) : (
          <button
            type="button"
            className={styles.panelActionLink}
            disabled={bot.paused}
            onClick={() => void triggerBotLookNow(bot.id)}
          >
            <span>{t('bots_up_next_look_now')}</span>
          </button>
        )}
      </div>

      <div className={styles.upNextMetaRow}>
        {running ? (
          <span>{t('bots_up_next_looking')}</span>
        ) : (
          <>
            {lastRunAt ? (
              <span>{t('bots_up_next_last_checked').replace('{time}', formatRelativeShort(lastRunAt, locale))}</span>
            ) : !lookOn ? (
              <span>{t('bots_up_next_disabled_hint')}</span>
            ) : null}
            {lookOn && nextSlotAt && !bot.paused && (
              <span>· {t('bots_up_next_next_slot').replace('{time}', formatSlotTime(nextSlotAt, locale))}</span>
            )}
          </>
        )}
      </div>

      {upNext?.state.error && !running && (
        <div className={styles.upNextErrorLine}>{upNext.state.error}</div>
      )}

      {openItems.length === 0 ? (
        <div className={styles.panelQuietEmpty}>{t('bots_up_next_empty')}</div>
      ) : (
        <div className={styles.panelStack}>
          {openItems.map(sug => (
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
                  disabled={actingId === sug.id}
                  onClick={() => void handleStart(sug.id)}
                >
                  {t('bots_up_next_start')}
                </button>
                <button
                  type="button"
                  className={styles.panelSubtleBtn}
                  disabled={actingId === sug.id}
                  onClick={() => void dismissBotSuggestion(bot.id, sug.id)}
                >
                  {t('bots_up_next_dismiss')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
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

  const handleCreateItem = async () => {
    const title = newItemTitle.trim()
    if (!title) return
    await upsertBotItem({
      botId: bot.id,
      title,
      summary: newItemSummary.trim(),
      status: 'planned',
    })
    setNewItemTitle('')
    setNewItemSummary('')
    setAddingItem(false)
  }

  const handleStatusChange = (item: BotItem, nextStatus: BotItemStatus) => {
    void upsertBotItem({
      botId: bot.id,
      id: item.id,
      status: nextStatus,
      ...(nextStatus !== 'needs_you' ? { snoozedUntil: null } : {}),
    })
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
              placeholder={t('bots_home_item_title_placeholder')}
              onChange={e => setNewItemTitle(e.target.value)}
            />
            <input
              type="text"
              className={styles.input}
              value={newItemSummary}
              placeholder={t('bots_home_item_summary_placeholder')}
              onChange={e => setNewItemSummary(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleCreateItem()
                }
              }}
            />
            <div className={styles.inlineComposerActions}>
              <button
                type="button"
                className={styles.panelSubtleBtn}
                onClick={() => setAddingItem(false)}
              >
                {t('bots_create_cancel')}
              </button>
              <button
                type="button"
                className={styles.inlineReplyBtn}
                disabled={!newItemTitle.trim()}
                onClick={() => void handleCreateItem()}
              >
                {t('bots_home_item_add')}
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
              return (
                <div key={item.id} className={styles.ledgerCard}>
                  <div className={styles.ledgerHead}>
                    <DropdownSelect
                      size="xs"
                      value={item.status}
                      ariaLabel={item.title}
                      items={[
                        { value: 'working', label: t('bots_item_status_working'), leading: <StatusDotIndicator color="var(--status-busy)" /> },
                        { value: 'waiting', label: t('bots_item_status_waiting'), leading: <StatusDotIndicator color="var(--fg-tertiary)" /> },
                        { value: 'planned', label: t('bots_item_status_planned'), leading: <StatusDotIndicator color="var(--fg-quaternary)" /> },
                        { value: 'needs_you', label: t('bots_item_status_needs_you'), leading: <StatusDotIndicator color="var(--status-attn)" /> },
                        { value: 'done', label: t('bots_item_status_done'), leading: <StatusDotIndicator color="var(--status-ok)" /> },
                      ]}
                      onChange={val => handleStatusChange(item, val as BotItemStatus)}
                    />
                    <span className={styles.ledgerTitle}>{item.title}</span>
                    <button
                      type="button"
                      className={styles.panelMiniIconBtn}
                      aria-label={t('bots_item_delete')}
                      onClick={() => void deleteBotItem(bot.id, item.id)}
                    >
                      <Icon name="row-close-x" size={12} />
                    </button>
                  </div>

                  {item.summary && (
                    <div className={styles.ledgerSummary}>{item.summary}</div>
                  )}

                  {lastNote && (
                    <div className={styles.ledgerNote}>
                      {lastNote.text}
                    </div>
                  )}

                  {item.linkedSessionIds.length > 0 && (
                    <div className={styles.panelChipRow}>
                      {item.linkedSessionIds.map(sid => {
                        const info = dispatchedLookup.get(sid)
                        return (
                          <button
                            key={sid}
                            type="button"
                            className={styles.sessionLinkChip}
                            onClick={() => jumpFromBotToSession(sid, bot.id)}
                          >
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
                          <span className={styles.ledgerDoneTag}>{t('bots_item_status_done')}</span>
                          <span className={styles.ledgerTitle}>{item.title}</span>
                          <button
                            type="button"
                            className={styles.panelMiniIconBtn}
                            aria-label={t('bots_item_delete')}
                            onClick={() => void deleteBotItem(bot.id, item.id)}
                          >
                            <Icon name="row-close-x" size={12} />
                          </button>
                        </div>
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
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'done'>('all')

  const normalizedQuery = query.trim().toLowerCase()
  const matchesText = (parts: Array<string | null | undefined>) => {
    if (!normalizedQuery) return true
    return parts.some(p => typeof p === 'string' && p.toLowerCase().includes(normalizedQuery))
  }

  const filteredDispatched = useMemo(() => {
    return tasks.filter(row => {
      if (statusFilter === 'active' && !row.working && !row.waiting) return false
      if (statusFilter === 'done' && (row.working || row.waiting)) return false
      return matchesText([row.title, row.channelName, row.projectName, row.gitBranch, row.botName])
    })
  }, [tasks, statusFilter, normalizedQuery])

  const groupedDispatched = useMemo(() => {
    const groups = new Map<string, BotDispatchedSessionInfo[]>()
    for (const row of filteredDispatched) {
      const key = row.channelName || row.projectName || t('bots_card_regular_chat')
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
                  const linkedItem = findLinkedItemForDispatchedSession(row.id)
                  const isRateWaiting = !row.waiting && linkedItem?.status === 'waiting'
                  const statusLabel = row.waiting
                    ? t('bots_card_status_waiting')
                    : isRateWaiting
                      ? t('bots_item_status_waiting')
                      : row.working
                        ? t('bots_card_status_working')
                        : t('bots_card_status_done')
                  const statusCls = row.waiting || isRateWaiting
                    ? styles.statusWaiting
                    : row.working
                      ? styles.statusWorking
                      : styles.statusDone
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
  const [name, setName] = useState(group.name)
  const [memberIds, setMemberIds] = useState<string[]>(() => group.members.map(m => m.botId))
  const [replyKind, setReplyKind] = useState<'all' | 'mentions' | 'bot'>(() => group.replyMode.kind)
  const [leadBotId, setLeadBotId] = useState<string>(() => (
    group.replyMode.kind === 'bot' ? group.replyMode.botId : (group.members[0]?.botId ?? '')
  ))
  const [saving, setSaving] = useState(false)
  const [savedFlash, setSavedFlash] = useState(false)
  const [confirmDissolve, setConfirmDissolve] = useState(false)

  useEffect(() => {
    setName(group.name)
    setMemberIds(group.members.map(m => m.botId))
    setReplyKind(group.replyMode.kind)
    setLeadBotId(group.replyMode.kind === 'bot' ? group.replyMode.botId : (group.members[0]?.botId ?? ''))
    setConfirmDissolve(false)
    setSavedFlash(false)
  }, [group.id, group.updatedAt])

  const selectedBots = useMemo(
    () => memberIds.map(id => snap.bots.find(b => b.id === id)).filter((b): b is BotDetail => Boolean(b)),
    [memberIds, snap.bots],
  )

  const toggleMember = (botId: string) => {
    setMemberIds(prev => {
      if (prev.includes(botId)) {
        if (prev.length <= BOT_GROUP_MEMBER_MIN) return prev
        return prev.filter(id => id !== botId)
      }
      return [...prev, botId]
    })
  }

  const handleSave = async () => {
    if (saving || memberIds.length < BOT_GROUP_MEMBER_MIN) return
    setSaving(true)
    try {
      const replyMode: BotGroupReplyMode = replyKind === 'mentions'
        ? { kind: 'mentions' }
        : replyKind === 'bot' && memberIds.includes(leadBotId)
          ? { kind: 'bot', botId: leadBotId }
          : { kind: 'all' }
      await updateBotGroupProfile({
        id: group.id,
        name: name.trim(),
        botIds: memberIds,
        replyMode,
      })
      setSavedFlash(true)
      setTimeout(() => setSavedFlash(false), 1800)
    } finally {
      setSaving(false)
    }
  }

  const handleDissolve = async () => {
    if (!confirmDissolve) {
      setConfirmDissolve(true)
      return
    }
    await deleteBotGroupRoom(group.id)
  }

  return (
    <div className={styles.panelScrollBody}>
      <div className={styles.panelSection}>
        <div className={styles.field}>
          <label className={styles.label}>{t('bots_group_name_label')}</label>
          <input
            type="text"
            className={styles.input}
            value={name}
            placeholder={t('bots_group_name_placeholder')}
            onChange={e => setName(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <div className={styles.fieldHeadRow}>
            <span className={styles.label}>{t('bots_group_members_label')}</span>
            <span className={styles.panelMetaTime}>
              {t('bots_group_members_selected').replace('{count}', String(memberIds.length))}
            </span>
          </div>
          <div className={styles.panelStackTight}>
            {snap.bots.map(bot => {
              const checked = memberIds.includes(bot.id)
              return (
                <button
                  key={bot.id}
                  type="button"
                  aria-pressed={checked}
                  className={`${styles.groupMemberOption}${checked ? ` ${styles.groupMemberOptionActive}` : ''}`}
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
        </div>

        <div className={styles.field}>
          <span className={styles.label}>{t('bots_group_reply_mode_label')}</span>
          <div className={styles.autonomyStack}>
            {selectedBots.length > 0 && (
              <div className={`${styles.autonomyOption}${replyKind === 'bot' ? ` ${styles.autonomyOptionActive}` : ''}`}>
                <div
                  role="button"
                  tabIndex={0}
                  className={styles.groupLeadOptionHead}
                  onClick={() => setReplyKind('bot')}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setReplyKind('bot')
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
                    value={memberIds.includes(leadBotId) ? leadBotId : selectedBots[0]!.id}
                    ariaLabel={t('bots_group_reply_mode_label')}
                    items={selectedBots.map(b => ({
                      value: b.id,
                      label: b.name,
                      leading: <BotAvatar tone={b.tone} glyph={b.glyph} avatarUrl={b.avatarDataUrl} size={14} />,
                    }))}
                    onChange={val => {
                      setLeadBotId(val)
                      setReplyKind('bot')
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
            <button
              type="button"
              className={`${styles.autonomyOption}${replyKind === 'all' ? ` ${styles.autonomyOptionActive}` : ''}`}
              onClick={() => setReplyKind('all')}
            >
              <span className={styles.autonomyTitle}>{t('bots_group_reply_all')}</span>
              <span className={styles.autonomyDesc}>{t('bots_group_reply_all_desc')}</span>
            </button>
            <button
              type="button"
              className={`${styles.autonomyOption}${replyKind === 'mentions' ? ` ${styles.autonomyOptionActive}` : ''}`}
              onClick={() => setReplyKind('mentions')}
            >
              <span className={styles.autonomyTitle}>{t('bots_group_reply_mentions')}</span>
              <span className={styles.autonomyDesc}>{t('bots_group_reply_mentions_desc')}</span>
            </button>
          </div>
        </div>

        <div className={styles.formActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={saving || memberIds.length < BOT_GROUP_MEMBER_MIN}
            onClick={() => void handleSave()}
          >
            {savedFlash ? t('bots_settings_saved') : t('bots_settings_save')}
          </button>
        </div>
      </div>

      <div className={styles.dangerCardCompact}>
        <div>
          <div className={styles.autonomyTitle}>{t('bots_group_dissolve')}</div>
          <div className={styles.autonomyDesc}>{t('bots_group_dissolve_desc')}</div>
        </div>
        <button
          type="button"
          className={`${styles.dangerBtn}${confirmDissolve ? ` ${styles.dangerBtnConfirm}` : ''}`}
          onClick={() => void handleDissolve()}
        >
          {confirmDissolve ? t('bots_group_dissolve_confirm') : t('bots_group_dissolve')}
        </button>
      </div>
    </div>
  )
}

export function BotRightPanel() {
  const snap = useBotsState()
  const activeGroup = snap.subMode === 'group' ? findBotGroupById(snap.activeGroupId) : null
  const currentSessionId = typeof window !== 'undefined' ? ((window as any).currentSessionId as string | undefined) : undefined
  const activeBot = findBotByHomeSessionId(currentSessionId) ?? findBotById(snap.activeBotId) ?? snap.bots[0] ?? null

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
      <div className={styles.rightPanelRoot}>
        <BotGroupPanelHeader group={activeGroup} running={running} />
        {snap.panelMode === 'bot-persona' || snap.settingsOpenInPanel ? (
          <BotGroupSettingsTabContent group={activeGroup} />
        ) : snap.panelMode === 'bot-chats' ? (
          <BotChatsTabContent tasks={groupTasks} showBotOwner />
        ) : (
          <BotGroupItemsTabContent group={activeGroup} />
        )}
      </div>
    )
  }

  if (!activeBot) return null

  const activity = snap.activityByBotId[activeBot.id]
  const tasks = snap.dispatchedSessions.filter(item => item.botId === activeBot.id)
  const metrics = computeBotMetrics(activeBot, snap)

  return (
    <div className={styles.rightPanelRoot}>
      <BotPanelHeader
        bot={activeBot}
        working={metrics.workingCount > 0}
      />

      {snap.panelMode === 'bot-persona' || snap.settingsOpenInPanel ? (
        <BotPersonaTabContent bot={activeBot} />
      ) : snap.panelMode === 'bot-chats' ? (
        <BotChatsTabContent tasks={tasks} />
      ) : (
        <BotItemsTabContent bot={activeBot} activity={activity} tasks={tasks} />
      )}
    </div>
  )
}
