import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { Icon } from '../../components/Icon'
import { t as tGlobal, useT } from '../../i18n'
import {
  BOT_TEMPLATES,
  DEFAULT_BOT_NOTIFICATION_POLICY,
  isRemoteWorkerHostId,
  parseWorkerSessionKey,
  workerSessionKey,
  type BotAutonomy,
  type BotGlyph,
  type BotListSnapshot,
  type BotNotificationPolicy,
  type BotStandingRulesConfig,
  type BotTemplateId,
  type BotTone,
} from '../../../../shared/bots'
import { BotAppearancePicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import { BotGroupCreateView, BotGroupRoomStage } from './BotGroupRoom'
import { BotNotificationPolicySection } from './BotNotificationPolicySection'
import { BotRightPanel } from './BotRightPanel'
import { FieldInfoButton } from './FieldInfoButton'
import { BotStandingRulesEditor } from './BotStandingRulesEditor'
import {
  BotWorkerModelPicker,
  parseBotWorkerModelDraft,
  resolveBotWorkerModelDraft,
  type BotWorkerModelDraft,
} from './BotWorkerModelPicker'
import {
  applyBotsSnapshot,
  attentionBadgeForSession,
  botGroupScopeId,
  createBotAndOpen,
  findBotByHomeSessionId,
  findBotById,
  findBotGroupById,
  findLinkedItemForDispatchedSession,
  findTrackedWorkerForDispatchedSession,
  getBotsState,
  handleBotGroupPushEvent,
  isBotHomeSession,
  formatBotUserFacingError,
  jumpFromBotToSession,
  openBotCreateView,
  openBotHomeChat,
  refreshBotActivity,
  refreshBotGroupsList,
  refreshBotsList,
  resetBotHomeChat,
  resolveBotCardStatusBadge,
  returnFromBotsCreateOverlay,
  setBotSettingsOpenInPanel,
  syncBotPanelSurfaceState,
  useBotsState,
} from './store'
import styles from './bots.module.css'

function currentLocaleKind(): 'zh' | 'en' {
  return (window as any).currentLang === 'en' ? 'en' : 'zh'
}

export function BotHeaderBar() {
  const t = useT()
  const snap = useBotsState()
  const [resetting, setResetting] = useState(false)
  if (snap.railSection !== 'bots') return null
  if (snap.subMode === 'create' || snap.subMode === 'create-group') return null
  if (snap.subMode === 'group') {
    const activeGroup = findBotGroupById(snap.activeGroupId)
    if (!activeGroup) return null
    return (
      <div className={styles.headerBar}>
        <div className={styles.headerIdentity}>
          <BotGroupAvatar members={activeGroup.memberSnapshots} avatarUrl={activeGroup.avatarDataUrl} size={22} />
          <span className={styles.headerName}>{activeGroup.name}</span>
        </div>
      </div>
    )
  }
  const currentId = typeof window !== 'undefined' ? ((window as any).currentSessionId as string | undefined) : undefined
  const activeBot = findBotById(snap.activeBotId) ?? findBotByHomeSessionId(currentId) ?? snap.bots[0] ?? null
  if (!activeBot) return null

  const handleResetChat = async () => {
    if (resetting) return
    setResetting(true)
    try {
      await resetBotHomeChat(activeBot.id)
    } finally {
      setResetting(false)
    }
  }

  return (
    <div className={styles.headerBar}>
      <div className={styles.headerIdentity}>
        <BotAvatar tone={activeBot.tone} glyph={activeBot.glyph} avatarUrl={activeBot.avatarDataUrl} size={22} />
        <span className={styles.headerName}>{activeBot.name}</span>
      </div>
      <div className={styles.headerActions}>
        <button
          type="button"
          className={styles.headerNewChatBtn}
          data-bot-new-chat={activeBot.id}
          disabled={resetting}
          onClick={() => void handleResetChat()}
        >
          <Icon name="plus" size={12} />
          <span>{t('bots_header_new_chat')}</span>
        </button>
      </div>
    </div>
  )
}

function summarizeCreateSoulPreview(markdown: string): string {
  for (const rawLine of (markdown || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const cleaned = trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '').trim()
    if (cleaned) return cleaned
  }
  return ''
}

export function BotCreateView({ initialTemplateId, hasExistingBots }: {
  initialTemplateId: BotTemplateId | null
  hasExistingBots: boolean
  activeBotId?: string | null
}) {
  const t = useT()
  const locale = currentLocaleKind()
  const defaultTemplate = BOT_TEMPLATES.find(item => item.id === (initialTemplateId ?? 'dev')) ?? BOT_TEMPLATES[0]
  const initialCopy = locale === 'zh' ? defaultTemplate.zh : defaultTemplate.en

  const [selectedTemplate, setSelectedTemplate] = useState<BotTemplateId>(defaultTemplate.id)
  const [name, setName] = useState(initialCopy.defaultName)
  const [description, setDescription] = useState(initialCopy.description)
  const [tone, setTone] = useState<BotTone>(defaultTemplate.tone)
  const [glyph, setGlyph] = useState<BotGlyph>(defaultTemplate.glyph)
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(null)
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [soulMarkdown, setSoulMarkdown] = useState(initialCopy.soulMarkdown)
  const [soulExpanded, setSoulExpanded] = useState(false)
  const [soulTouched, setSoulTouched] = useState(false)
  const [replacedSoulUndo, setReplacedSoulUndo] = useState<{ templateLabel: string; previousSoul: string } | null>(null)
  const [skills, setSkills] = useState<string[]>(() => [...defaultTemplate.skills])
  const [addingSkill, setAddingSkill] = useState(false)
  const [skillDraft, setSkillDraft] = useState('')
  const [autonomy, setAutonomy] = useState<BotAutonomy>(defaultTemplate.autonomy)
  const [notificationPolicy, setNotificationPolicy] = useState<BotNotificationPolicy>(DEFAULT_BOT_NOTIFICATION_POLICY)
  const [standingRules, setStandingRules] = useState<BotStandingRulesConfig | null>(null)
  const [modelDraft, setModelDraft] = useState<BotWorkerModelDraft>(() => parseBotWorkerModelDraft(null))
  const [thinkingLevel, setThinkingLevel] = useState<string | null>(null)
  const [workerModelDraft, setWorkerModelDraft] = useState<BotWorkerModelDraft>(() => parseBotWorkerModelDraft(null))
  const [workerThinkingLevel, setWorkerThinkingLevel] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const applyTemplate = (id: BotTemplateId) => {
    const tpl = BOT_TEMPLATES.find(item => item.id === id)
    if (!tpl) return
    const copy = locale === 'zh' ? tpl.zh : tpl.en
    if (soulTouched && soulMarkdown.trim() && soulMarkdown.trim() !== copy.soulMarkdown.trim()) {
      setReplacedSoulUndo({ templateLabel: copy.label, previousSoul: soulMarkdown })
    } else {
      setReplacedSoulUndo(null)
    }
    setSelectedTemplate(id)
    setName(copy.defaultName)
    setDescription(copy.description)
    setTone(tpl.tone)
    setGlyph(tpl.glyph)
    setSoulMarkdown(copy.soulMarkdown)
    setSoulTouched(false)
    setSkills([...tpl.skills])
    setAddingSkill(false)
    setSkillDraft('')
    setAutonomy(tpl.autonomy)
    setStandingRules(null)
  }

  const commitPendingSkills = (base: readonly string[], rawDraft: string): string[] => {
    const additions = rawDraft
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    if (additions.length === 0) return [...base]
    const merged = [...base]
    for (const item of additions) {
      if (!merged.includes(item)) merged.push(item)
    }
    return merged
  }

  const handleAddSkill = () => {
    const next = commitPendingSkills(skills, skillDraft)
    setSkills(next)
    setSkillDraft('')
    setAddingSkill(false)
  }

  const handleRemoveSkill = (target: string) => {
    setSkills(prev => prev.filter(item => item !== target))
  }

  const handleSubmit = async () => {
    if (submitting || !name.trim()) return
    const resolvedModel = resolveBotWorkerModelDraft(modelDraft)
    if (!resolvedModel.ok) {
      ;(window as any).showToast?.(t('bots_model_pick_required'))
      return
    }
    const resolvedWorkerModel = resolveBotWorkerModelDraft(workerModelDraft)
    if (!resolvedWorkerModel.ok) {
      ;(window as any).showToast?.(t('bots_worker_model_pick_required'))
      return
    }
    const finalSkills = commitPendingSkills(skills, skillDraft)
    setSubmitting(true)
    try {
      await createBotAndOpen({
        name: name.trim(),
        description: description.trim(),
        tone,
        glyph,
        ...(avatarDataUrl ? { avatarDataUrl } : {}),
        soulMarkdown,
        skills: finalSkills,
        autonomy,
        notificationPolicy,
        ...(standingRules ? { standingRules } : {}),
        model: resolvedModel.value,
        thinkingLevel,
        workerModel: resolvedWorkerModel.value,
        workerThinkingLevel,
        templateId: selectedTemplate,
      })
    } catch (error: any) {
      ;(window as any).showToast?.(formatBotUserFacingError(error))
    } finally {
      setSubmitting(false)
    }
  }

  const pageHeading = hasExistingBots ? t('bots_create_title') : t('bots_empty_title')
  const soulPreview = summarizeCreateSoulPreview(soulMarkdown) || t('bots_config_soul_empty')

  return (
    <div
      className={`${styles.page} ${styles.pageNoSubheader}`}
      data-bot-create-page="true"
      onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault()
          void handleSubmit()
        }
      }}
    >
      <div className={styles.pageHead}>
        <div className={styles.pageTitleRow}>
          <h1 className={styles.pageTitle}>{pageHeading}</h1>
          <FieldInfoButton
            label={pageHeading}
            infoKey="create-bot-intro"
            items={[hasExistingBots ? t('bots_create_subtitle') : t('bots_empty_desc')]}
          />
        </div>
        {!hasExistingBots ? (
          <p className={styles.pageSubtitle}>{t('bots_create_first_run_hint')}</p>
        ) : null}
      </div>

      <section className={styles.configGroup}>
        <span className={styles.label}>{t('bots_create_templates_label')}</span>
        <div className={styles.templatePillRow}>
          {BOT_TEMPLATES.map(tpl => {
            const copy = locale === 'zh' ? tpl.zh : tpl.en
            const active = selectedTemplate === tpl.id
            return (
              <button
                key={tpl.id}
                type="button"
                data-bot-template-pill={tpl.id}
                aria-pressed={active}
                className={`${styles.templatePill}${active ? ` ${styles.templatePillActive}` : ''}`}
                onClick={() => applyTemplate(tpl.id)}
              >
                <BotAvatar tone={tpl.tone} glyph={tpl.glyph} size={18} />
                <span>{copy.label}</span>
              </button>
            )
          })}
        </div>
      </section>

      <section className={styles.configGroup}>
        <span className={styles.label}>{t('bots_config_group_identity')}</span>
        <div className={styles.identityHeroRow}>
          <button
            type="button"
            className={`${styles.identityAvatarBtn}${appearanceOpen ? ` ${styles.identityAvatarBtnOpen}` : ''}`}
            data-bot-create-appearance-toggle="true"
            aria-expanded={appearanceOpen}
            aria-label={t('bots_create_color_label')}
            disabled={submitting}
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
            onChange={e => setName(e.target.value)}
          />
        </div>

        {appearanceOpen ? (
          <div className={styles.appearancePopoverWrap}>
            <BotAppearancePicker
              compact
              tone={tone}
              glyph={glyph}
              avatarDataUrl={avatarDataUrl}
              onToneChange={setTone}
              onGlyphChange={setGlyph}
              onAvatarChange={setAvatarDataUrl}
              disabled={submitting}
            />
            <div className={styles.appearanceDoneRow}>
              <button
                type="button"
                className={styles.panelLinkBtn}
                data-bot-create-appearance-done="true"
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
          onChange={e => setDescription(e.target.value)}
        />
      </section>

      <section className={styles.configGroup}>
        <div className={styles.drillCard}>
          <button
            type="button"
            className={styles.drillRow}
            data-bot-create-soul-toggle="true"
            aria-expanded={soulExpanded}
            onClick={() => setSoulExpanded(prev => !prev)}
          >
            <div className={styles.drillRowMain}>
              <div className={styles.drillRowTitleLine}>
                <span className={styles.drillRowTitle}>{t('bots_config_soul_row')}</span>
                <span className={styles.drillRowFileBadge}>SOUL.md</span>
              </div>
              {!soulExpanded ? (
                <div className={styles.drillRowPreview}>{soulPreview}</div>
              ) : null}
            </div>
            <span className={styles.drillRowActionHint} aria-hidden="true">
              {soulExpanded ? <span>{t('bots_create_collapse')}</span> : null}
              <Icon name={soulExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
            </span>
          </button>

          {soulExpanded ? (
            <div className={styles.inlineSoulEditorWrap}>
              <textarea
                className={styles.inlineSoulTextarea}
                data-bot-create-soul-textarea="true"
                aria-label={t('bots_create_soul_label')}
                value={soulMarkdown}
                onChange={e => {
                  setSoulMarkdown(e.target.value)
                  setSoulTouched(true)
                  setReplacedSoulUndo(null)
                }}
              />
            </div>
          ) : null}
        </div>

        {replacedSoulUndo ? (
          <div className={styles.soulUndoNotice} data-bot-create-soul-undo-notice="true">
            <span>
              {t('bots_create_soul_replaced_notice').replace('{template}', replacedSoulUndo.templateLabel)}
            </span>
            <span>·</span>
            <button
              type="button"
              className={styles.soulUndoBtn}
              onClick={() => {
                setSoulMarkdown(replacedSoulUndo.previousSoul)
                setSoulTouched(true)
                setReplacedSoulUndo(null)
              }}
            >
              {t('bots_create_soul_undo')}
            </button>
          </div>
        ) : null}
      </section>

      <div className={styles.field}>
        <div className={styles.labelWithInfo}>
          <span className={styles.label}>{t('bots_conn_skills_title')}</span>
          <FieldInfoButton
            label={t('bots_conn_skills_title')}
            infoKey="create-bot-skills"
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
              data-bot-create-skill-input="true"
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
              data-bot-create-skill-add="true"
              onClick={() => setAddingSkill(true)}
            >
              <Icon name="plus" size={11} />
              <span>{t('bots_skills_add_chip')}</span>
            </button>
          )}
        </div>
      </div>

      <div className={styles.field}>
        <div className={styles.labelWithInfo}>
          <span className={styles.label}>{t('bots_create_autonomy_label')}</span>
          <FieldInfoButton
            label={t('bots_create_autonomy_label')}
            infoKey="create-bot-autonomy"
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
            onClick={() => setAutonomy('ask')}
          >
            {t('bots_autonomy_ask')}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={autonomy === 'auto'}
            className={`${styles.segmentBtn}${autonomy === 'auto' ? ` ${styles.segmentBtnActive}` : ''}`}
            onClick={() => setAutonomy('auto')}
          >
            {t('bots_autonomy_auto_short')}
          </button>
        </div>
      </div>

      <BotStandingRulesEditor
        idPrefix="create-bot"
        autonomy={autonomy}
        value={standingRules}
        disabled={submitting}
        onChange={setStandingRules}
      />

      <BotNotificationPolicySection
        value={notificationPolicy}
        infoKey="create-bot-notification-policy"
        disabled={submitting}
        onChange={setNotificationPolicy}
      />

      <BotWorkerModelPicker
        idPrefix="bots-create-model"
        mode="bot"
        compact
        compactHintInPopover
        draft={modelDraft}
        thinkingLevel={thinkingLevel}
        onChange={setModelDraft}
        onThinkingLevelChange={setThinkingLevel}
        disabled={submitting}
      />

      <BotWorkerModelPicker
        idPrefix="bots-create-worker-model"
        mode="worker"
        compact
        compactHintInPopover
        draft={workerModelDraft}
        thinkingLevel={workerThinkingLevel}
        onChange={setWorkerModelDraft}
        onThinkingLevelChange={setWorkerThinkingLevel}
        disabled={submitting}
      />

      <div className={styles.createFooterActions}>
        {(hasExistingBots || getBotsState().groups.length > 0) && (
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={() => returnFromBotsCreateOverlay()}
          >
            {t('bots_create_cancel')}
          </button>
        )}
        <button
          type="button"
          className={styles.primaryBtn}
          disabled={submitting || !name.trim()}
          onClick={() => void handleSubmit()}
        >
          {t('bots_create_submit')}
        </button>
      </div>
    </div>
  )
}

function BotsOverlayPage() {
  const snap = useBotsState()
  if (snap.subMode === 'create-group') {
    return <BotGroupCreateView />
  }
  return (
    <BotCreateView
      key={snap.createTemplateId ?? 'dev'}
      initialTemplateId={snap.createTemplateId}
      hasExistingBots={snap.bots.length > 0}
      activeBotId={snap.activeBotId}
    />
  )
}

export function BotInlineDispatchedCard({
  threadId,
  hostId,
  botSessionId,
}: {
  threadId: string
  hostId?: string
  botSessionId?: string
}) {
  const t = useT()
  const snap = useBotsState()
  const parsed = parseWorkerSessionKey(threadId, hostId)
  const sessionKey = parsed.sessionKey || threadId
  const ownerBot = findBotByHomeSessionId(botSessionId) ?? findBotById(snap.activeBotId)
  const item = snap.dispatchedSessions.find(row => row.id === sessionKey)
    ?? (!parsed.isRemote ? snap.dispatchedSessions.find(row => row.id === threadId) : undefined)
  const known = (typeof window !== 'undefined'
    ? ((window as any).getKnownSessionInfo?.(sessionKey) ?? (!parsed.isRemote ? (window as any).getKnownSessionInfo?.(threadId) : null))
    : null) || null
  const linkedItem = findLinkedItemForDispatchedSession(sessionKey, snap)
    ?? (!parsed.isRemote ? findLinkedItemForDispatchedSession(threadId, snap) : null)
  const trackedWorker = findTrackedWorkerForDispatchedSession(sessionKey, snap)
    ?? (!parsed.isRemote ? findTrackedWorkerForDispatchedSession(threadId, snap) : null)
  const statusBadge = resolveBotCardStatusBadge({
    waiting: Boolean(item?.waiting),
    working: Boolean(item?.working ?? known?.isWorking),
    hasSessionRecord: Boolean(item || known),
    linkedItem,
    trackedWorker,
  })
  const isRateWaiting = statusBadge.kind === 'rate_waiting'
  const resolvedHostId = parsed.isRemote ? parsed.hostId : (item?.hostId && isRemoteWorkerHostId(item.hostId) ? item.hostId : null)
  const hostLabel = resolvedHostId ? (item?.hostName || resolvedHostId) : null

  const title = item?.title || (typeof known?.title === 'string' && known.title.trim() ? known.title.trim() : '') || t('bots_card_enter_session')
  const projectLabel = item?.projectName || t('bots_card_regular_chat')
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
          {isRateWaiting && linkedItem?.summary && <span>· {linkedItem.summary}</span>}
        </div>
      </div>
      <div className={styles.taskActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          data-created-thread-id={parsed.threadId || threadId}
          {...(resolvedHostId ? { 'data-created-thread-host-id': resolvedHostId } : {})}
          onClick={e => {
            e.stopPropagation()
            jumpFromBotToSession(sessionKey, ownerBot?.id ?? item?.botId ?? null)
          }}
        >
          {item?.working && !item?.waiting ? t('bots_card_view_progress') : t('bots_card_enter_session')}
        </button>
      </div>
    </div>
  )
}

function escapeBotCardHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function projectNameFromSessionWorkdir(workdir: unknown): string | null {
  if (typeof workdir !== 'string' || !workdir.trim()) return null
  const normalized = workdir.trim().replace(/[\\/]+$/, '')
  if (!normalized || /[\\/]sessions[\\/][^\\/]+$/i.test(normalized) || /[\\/]bots[\\/][^\\/]+$/i.test(normalized)) {
    return null
  }
  const parts = normalized.split(/[\\/]/)
  return parts[parts.length - 1] || null
}

export function renderBotCreatedThreadListHtml(entries: readonly (string | { threadId: string; hostId?: string })[]): string {
  if (entries.length === 0) return ''
  const snap = getBotsState()
  return entries.map(entry => {
    const rawThreadId = typeof entry === 'string' ? entry : entry.threadId
    const explicitHostId = typeof entry === 'string' ? undefined : entry.hostId?.trim() || undefined
    const parsed = parseWorkerSessionKey(rawThreadId, explicitHostId)
    const sessionKey = parsed.sessionKey || workerSessionKey(rawThreadId, explicitHostId)
    const rawId = parsed.threadId || rawThreadId
    const item = snap.dispatchedSessions.find(d => d.id === sessionKey)
      ?? (!parsed.isRemote ? snap.dispatchedSessions.find(d => d.id === rawId) : null)
      ?? null
    const linkedItem = findLinkedItemForDispatchedSession(sessionKey, snap)
      ?? (!parsed.isRemote ? findLinkedItemForDispatchedSession(rawId, snap) : null)
    const trackedWorker = findTrackedWorkerForDispatchedSession(sessionKey, snap)
      ?? (!parsed.isRemote ? findTrackedWorkerForDispatchedSession(rawId, snap) : null)
    const known = (typeof window !== 'undefined'
      ? ((window as any).getKnownSessionInfo?.(sessionKey) ?? (!parsed.isRemote ? (window as any).getKnownSessionInfo?.(rawId) : null))
      : null) || null
    const resolvedHostId = parsed.isRemote
      ? parsed.hostId
      : (item?.hostId && isRemoteWorkerHostId(item.hostId) ? item.hostId : undefined)
    const hostLabel = resolvedHostId ? (item?.hostName || resolvedHostId) : null
    const rawTitle = (item?.title || (typeof known?.title === 'string' ? known.title.trim() : '') || '').trim()
    const title = rawTitle || tGlobal('chat_activity_created_thread_label')
    const projectName = item?.projectName ?? projectNameFromSessionWorkdir(known?.workdir ?? known?.cwd)
    const projectLabel = projectName || tGlobal('bots_card_regular_chat')
    const gitBranch = item?.gitBranch || (typeof known?.gitBranch === 'string' && known.gitBranch.trim() ? known.gitBranch.trim() : null)
    const waiting = Boolean(item?.waiting)
    const working = Boolean(item?.working ?? known?.isWorking)
    const statusBadge = resolveBotCardStatusBadge({
      waiting,
      working,
      hasSessionRecord: Boolean(item || known),
      linkedItem,
      trackedWorker,
    })
    const isRateWaiting = statusBadge.kind === 'rate_waiting'
    const statusLabel = statusBadge.labelKey ? tGlobal(statusBadge.labelKey) : ''
    const statusCls = statusBadge.kind === 'waiting' || statusBadge.kind === 'rate_waiting'
      ? styles.statusWaiting
      : statusBadge.kind === 'working'
        ? styles.statusWorking
        : statusBadge.kind === 'failed'
          ? styles.statusFailed
          : styles.statusDone
    const enterLabel = statusBadge.kind === 'working' ? tGlobal('bots_card_view_progress') : tGlobal('bots_card_enter_session')
    const hostAttr = resolvedHostId ? ` data-created-thread-host-id="${escapeBotCardHtml(resolvedHostId)}"` : ''
    const hostPrefixHtml = hostLabel
      ? `<span>${escapeBotCardHtml(hostLabel)}${item?.remoteOffline ? ` (${escapeBotCardHtml(tGlobal('bots_remote_host_offline'))})` : ''} · </span>`
      : ''
    const statusBadgeHtml = statusBadge.kind !== 'unknown'
      ? `<span class="${styles.statusBadge} ${statusCls}">${escapeBotCardHtml(statusLabel)}</span>`
      : ''
    return `<div class="${styles.inlineTaskCard}" data-bot-dispatched-thread-id="${escapeBotCardHtml(sessionKey)}">`
      + `<div class="${styles.taskMain}">`
      + `<div class="${styles.taskTitleLine}">`
      + `<span class="${styles.taskTitle}">${escapeBotCardHtml(title)}</span>`
      + statusBadgeHtml
      + `</div>`
      + `<div class="${styles.taskSubline}">`
      + hostPrefixHtml
      + `<span>${escapeBotCardHtml(projectLabel)}</span>`
      + (gitBranch ? `<span>· ${escapeBotCardHtml(gitBranch)}</span>` : '')
      + (isRateWaiting && linkedItem?.summary ? `<span>· ${escapeBotCardHtml(linkedItem.summary)}</span>` : '')
      + `</div>`
      + `</div>`
      + `<div class="${styles.taskActions}">`
      + `<button type="button" class="${styles.primaryBtn}" data-created-thread-id="${escapeBotCardHtml(rawId)}"${hostAttr}>${escapeBotCardHtml(enterLabel)}</button>`
      + `</div>`
      + `</div>`
  }).join('')
}

let mountedOverlay: Element | null = null
let mountedHeader: Element | null = null
let mountedRightPanel: Element | null = null
let mountedGroupStage: Element | null = null

export function mountBotsSurfaces(): void {
  if (typeof document === 'undefined') return
  const overlayHost = document.getElementById('bots-view-content')
  if (overlayHost && mountedOverlay !== overlayHost) {
    mountedOverlay = overlayHost
    createRoot(overlayHost).render(<BotsOverlayPage />)
  }
  const headerHost = document.getElementById('bot-header-host')
  if (headerHost && mountedHeader !== headerHost) {
    mountedHeader = headerHost
    createRoot(headerHost).render(<BotHeaderBar />)
  }
  const rightPanelHost = document.getElementById('bot-right-panel-host')
  if (rightPanelHost && mountedRightPanel !== rightPanelHost) {
    mountedRightPanel = rightPanelHost
    createRoot(rightPanelHost).render(<BotRightPanel />)
  }
  const groupStageHost = document.getElementById('bot-group-room-host')
  if (groupStageHost && mountedGroupStage !== groupStageHost) {
    mountedGroupStage = groupStageHost
    createRoot(groupStageHost).render(<BotGroupRoomStage />)
  }
}

export function initBotsBridge(): void {
  if (typeof window === 'undefined') return
  window.klaus?.on?.botsChanged?.((snapshot: BotListSnapshot) => {
    applyBotsSnapshot(snapshot)
  })
  window.klaus?.on?.botGroupsEvent?.(handleBotGroupPushEvent)
  window.klaus?.on?.cronFailed?.(() => {
    const activeId = getBotsState().activeBotId
    if (activeId) void refreshBotActivity(activeId)
  })
  void refreshBotsList()
  void refreshBotGroupsList()

  ;(window as any).showBotsView = () => {
    document.getElementById('bots-view')?.classList.add('active')
    mountBotsSurfaces()
  }
  ;(window as any).hideBotsView = () => {
    document.getElementById('bots-view')?.classList.remove('active')
  }
  ;(window as any).klausActiveBotGroupScopeId = () => {
    const s = getBotsState()
    return s.railSection === 'bots' && s.subMode === 'group' && s.activeGroupId
      ? botGroupScopeId(s.activeGroupId)
      : null
  }
  ;(window as any).klausIsBotHomeSession = (sessionId?: string | null) => {
    if (!sessionId) return false
    const known = (window as any).getKnownSessionInfo?.(sessionId) ?? null
    return isBotHomeSession(sessionId, known)
  }
  ;(window as any).klausBotAttentionBadge = (sessionId?: string | null) => {
    return attentionBadgeForSession(sessionId)
  }
  ;(window as any).klausSyncBotPanelMode = (mode: string, open: boolean) => {
    syncBotPanelSurfaceState(mode, open)
  }
  ;(window as any).klausCloseBotInlineSettings = () => {
    setBotSettingsOpenInPanel(false)
  }
  ;(window as any).klausOpenBotCreate = (templateId?: BotTemplateId | null) => {
    openBotCreateView(templateId ?? 'dev')
  }
  ;(window as any).klausOpenBotHomeById = (botId: string) => {
    return openBotHomeChat(botId)
  }
}
