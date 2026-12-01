import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { Icon } from '../../components/Icon'
import { t as tGlobal, useT } from '../../i18n'
import {
  BOT_TEMPLATES,
  type BotAutonomy,
  type BotGlyph,
  type BotListSnapshot,
  type BotTemplateId,
  type BotTone,
} from '../../../../shared/bots'
import { BotAppearancePicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar } from './BotAvatar'
import { BotGroupCreateView, BotGroupRoomStage } from './BotGroupRoom'
import { BotRightPanel } from './BotRightPanel'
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
  getBotsState,
  handleBotGroupPushEvent,
  isBotHomeSession,
  jumpFromBotToSession,
  openBotCreateView,
  openBotHomeChat,
  refreshBotActivity,
  refreshBotGroupsList,
  refreshBotsList,
  resetBotHomeChat,
  returnFromBotsCreateOverlay,
  setBotSettingsOpenInPanel,
  syncBotPanelSurfaceState,
  useBotsState,
} from './store'
import styles from './bots.module.css'

function currentLocaleKind(): 'zh' | 'en' {
  return (window as any).currentLang === 'en' ? 'en' : 'zh'
}

function BotHeaderBar() {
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
          <BotGroupAvatar members={activeGroup.memberSnapshots} size={22} />
          <span className={styles.headerName}>{activeGroup.name}</span>
        </div>
      </div>
    )
  }
  const currentId = typeof window !== 'undefined' ? ((window as any).currentSessionId as string | undefined) : undefined
  const activeBot = findBotByHomeSessionId(currentId) ?? findBotById(snap.activeBotId) ?? snap.bots[0] ?? null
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

function BotCreateView({ initialTemplateId, hasExistingBots, activeBotId }: {
  initialTemplateId: BotTemplateId | null
  hasExistingBots: boolean
  activeBotId: string | null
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
  const [soulMarkdown, setSoulMarkdown] = useState(initialCopy.soulMarkdown)
  const [skillsText, setSkillsText] = useState(defaultTemplate.skills.join(', '))
  const [autonomy, setAutonomy] = useState<BotAutonomy>(defaultTemplate.autonomy)
  const [workerModelDraft, setWorkerModelDraft] = useState<BotWorkerModelDraft>(() => parseBotWorkerModelDraft(null))
  const [submitting, setSubmitting] = useState(false)

  const applyTemplate = (id: BotTemplateId) => {
    const tpl = BOT_TEMPLATES.find(item => item.id === id)
    if (!tpl) return
    const copy = locale === 'zh' ? tpl.zh : tpl.en
    setSelectedTemplate(id)
    setName(copy.defaultName)
    setDescription(copy.description)
    setTone(tpl.tone)
    setGlyph(tpl.glyph)
    setSoulMarkdown(copy.soulMarkdown)
    setSkillsText(tpl.skills.join(', '))
    setAutonomy(tpl.autonomy)
  }

  const handleSubmit = async () => {
    if (submitting || !name.trim()) return
    const resolvedWorkerModel = resolveBotWorkerModelDraft(workerModelDraft)
    if (!resolvedWorkerModel.ok) {
      ;(window as any).showToast?.(t('bots_worker_model_pick_required'))
      return
    }
    setSubmitting(true)
    try {
      const skills = skillsText.split(',').map(s => s.trim()).filter(Boolean)
      await createBotAndOpen({
        name: name.trim(),
        description: description.trim(),
        tone,
        glyph,
        ...(avatarDataUrl ? { avatarDataUrl } : {}),
        soulMarkdown,
        skills,
        autonomy,
        workerModel: resolvedWorkerModel.value,
        templateId: selectedTemplate,
      })
    } catch (error: any) {
      ;(window as any).showToast?.(error?.message || String(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className={`${styles.page} ${styles.pageNoSubheader}`}>
      <div className={styles.pageHead}>
        <h1 className={styles.pageTitle}>{hasExistingBots ? t('bots_create_title') : t('bots_empty_title')}</h1>
        <p className={styles.pageSubtitle}>{hasExistingBots ? t('bots_create_subtitle') : t('bots_empty_desc')}</p>
      </div>

      <div>
        <div className={styles.sectionLabel}>{t('bots_create_templates_label')}</div>
        <div className={styles.templateGrid}>
          {BOT_TEMPLATES.map(tpl => {
            const copy = locale === 'zh' ? tpl.zh : tpl.en
            const active = selectedTemplate === tpl.id
            return (
              <button
                key={tpl.id}
                type="button"
                className={`${styles.templateCard}${active ? ` ${styles.templateCardActive}` : ''}`}
                onClick={() => applyTemplate(tpl.id)}
              >
                <span className={styles.templateHead}>
                  <BotAvatar tone={tpl.tone} glyph={tpl.glyph} size={24} />
                  <span>{copy.label}</span>
                </span>
                <span className={styles.templateDesc}>{copy.description}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className={styles.formCard}>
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
            tone={tone}
            glyph={glyph}
            avatarDataUrl={avatarDataUrl}
            onToneChange={setTone}
            onGlyphChange={setGlyph}
            onAvatarChange={setAvatarDataUrl}
            disabled={submitting}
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
          <label className={styles.label}>{t('bots_create_soul_label')}</label>
          <textarea
            className={styles.textarea}
            value={soulMarkdown}
            onChange={e => setSoulMarkdown(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label}>{t('bots_create_skills_label')}</label>
          <input
            type="text"
            className={styles.input}
            value={skillsText}
            placeholder={t('bots_create_skills_placeholder')}
            onChange={e => setSkillsText(e.target.value)}
          />
        </div>

        <div className={styles.field}>
          <span className={styles.label}>{t('bots_create_autonomy_label')}</span>
          <div className={styles.autonomyGrid}>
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
          idPrefix="bots-create-worker-model"
          draft={workerModelDraft}
          onChange={setWorkerModelDraft}
          disabled={submitting}
        />

        <div className={styles.formActions}>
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
      initialTemplateId={snap.createTemplateId}
      hasExistingBots={snap.bots.length > 0}
      activeBotId={snap.activeBotId}
    />
  )
}

export function BotInlineDispatchedCard({
  threadId,
  botSessionId,
}: {
  threadId: string
  botSessionId?: string
}) {
  const t = useT()
  const snap = useBotsState()
  const ownerBot = findBotByHomeSessionId(botSessionId) ?? findBotById(snap.activeBotId)
  const item = snap.dispatchedSessions.find(row => row.id === threadId)
  const linkedItem = findLinkedItemForDispatchedSession(threadId, snap)
  const isRateWaiting = !item?.waiting && linkedItem?.status === 'waiting'

  const title = item?.title || t('bots_card_enter_session')
  const projectLabel = item?.projectName || t('bots_card_regular_chat')
  const statusLabel = item?.waiting
    ? t('bots_card_status_waiting')
    : isRateWaiting
      ? t('bots_item_status_waiting')
      : item?.working
        ? t('bots_card_status_working')
        : t('bots_card_status_done')
  const statusCls = item?.waiting || isRateWaiting
    ? styles.statusWaiting
    : item?.working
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
          {isRateWaiting && linkedItem?.summary && <span>· {linkedItem.summary}</span>}
        </div>
      </div>
      <div className={styles.taskActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          data-created-thread-id={threadId}
          onClick={e => {
            e.stopPropagation()
            jumpFromBotToSession(threadId, ownerBot?.id ?? item?.botId ?? null)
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

export function renderBotCreatedThreadListHtml(threadIds: readonly string[]): string {
  if (threadIds.length === 0) return ''
  const snap = getBotsState()
  return threadIds.map(threadId => {
    const item = snap.dispatchedSessions.find(d => d.id === threadId) ?? null
    const linkedItem = findLinkedItemForDispatchedSession(threadId, snap)
    const known = (typeof window !== 'undefined' ? (window as any).getKnownSessionInfo?.(threadId) : null) || null
    const rawTitle = (item?.title || (typeof known?.title === 'string' ? known.title.trim() : '') || '').trim()
    const title = rawTitle || tGlobal('chat_activity_created_thread_label')
    const projectName = item?.projectName ?? projectNameFromSessionWorkdir(known?.workdir ?? known?.cwd)
    const projectLabel = projectName || tGlobal('bots_card_regular_chat')
    const gitBranch = item?.gitBranch || (typeof known?.gitBranch === 'string' && known.gitBranch.trim() ? known.gitBranch.trim() : null)
    const waiting = Boolean(item?.waiting)
    const isRateWaiting = !waiting && linkedItem?.status === 'waiting'
    const working = Boolean(item?.working ?? known?.isWorking)
    const statusLabel = waiting
      ? tGlobal('bots_card_status_waiting')
      : isRateWaiting
        ? tGlobal('bots_item_status_waiting')
        : working
          ? tGlobal('bots_card_status_working')
          : tGlobal('bots_card_status_done')
    const statusCls = waiting || isRateWaiting
      ? styles.statusWaiting
      : working
        ? styles.statusWorking
        : styles.statusDone
    const enterLabel = working && !waiting && !isRateWaiting ? tGlobal('bots_card_view_progress') : tGlobal('bots_card_enter_session')
    return `<div class="${styles.inlineTaskCard}" data-bot-dispatched-thread-id="${escapeBotCardHtml(threadId)}">`
      + `<div class="${styles.taskMain}">`
      + `<div class="${styles.taskTitleLine}">`
      + `<span class="${styles.taskTitle}">${escapeBotCardHtml(title)}</span>`
      + `<span class="${styles.statusBadge} ${statusCls}">${escapeBotCardHtml(statusLabel)}</span>`
      + `</div>`
      + `<div class="${styles.taskSubline}">`
      + `<span>${escapeBotCardHtml(projectLabel)}</span>`
      + (gitBranch ? `<span>· ${escapeBotCardHtml(gitBranch)}</span>` : '')
      + (isRateWaiting && linkedItem?.summary ? `<span>· ${escapeBotCardHtml(linkedItem.summary)}</span>` : '')
      + `</div>`
      + `</div>`
      + `<div class="${styles.taskActions}">`
      + `<button type="button" class="${styles.primaryBtn}" data-created-thread-id="${escapeBotCardHtml(threadId)}">${escapeBotCardHtml(enterLabel)}</button>`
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
