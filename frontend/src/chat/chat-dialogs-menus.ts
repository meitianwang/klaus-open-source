import { setLanguage, tt } from '../app/i18n'
import { registerOverlay } from '../app/overlay-registry'
import { escapeHtml, showToast } from '../app/ui-shared'
import { icon as klausIcon } from '../icons'
import type { PendingComposerSubmission } from './composer/pending-submission'
import type { FeedbackAttachment, SessionInfo } from './engine-events'
import { openImagePreview } from './image-preview'
import { computeUserSubmenuPosition, readNativeOverlayInsetRight } from './user-submenu-layout'
import {
  ensureFloatingRoot,
  positionFloatingAtPoint,
  snapFloorToDevicePixel,
  snapToDevicePixel,
} from '../app/floating-position'

const SUGGESTION_MAX_ATTACHMENTS = 8
const SUGGESTION_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024

export interface SuggestionDialogDeps {
  getKlausApi: () => typeof window.klaus
  formatFileSize: (size: number | undefined) => string
  fileExtLabel: (name: string) => string
}

function renderSuggestionAttachments(
  listEl: HTMLElement,
  attachments: FeedbackAttachment[],
  deps: SuggestionDialogDeps,
) {
  if (!listEl) return
  if (!attachments.length) {
    listEl.innerHTML = `<div class="suggestion-attachment-empty">${escapeHtml(tt('suggestion_no_attachments') || 'No attachments yet')}</div>`
    return
  }
  listEl.innerHTML = attachments.map((attachment, idx: number) => {
    const name = attachment.name || attachment.path?.split(/[\\/]/).pop() || 'attachment'
    const meta = deps.formatFileSize(attachment.size)
    const isScreenshot = attachment.kind === 'screenshot' && attachment.previewUrl
    if (isScreenshot) {
      return `
        <div class="suggestion-attachment-shot">
          <button class="suggestion-shot-preview" type="button" data-preview-screenshot="${idx}" title="${escapeHtml(name)}">
            <img src="${escapeHtml(attachment.previewUrl)}" alt="${escapeHtml(name)}">
          </button>
          <button class="suggestion-attachment-remove suggestion-shot-remove" type="button" data-remove-attachment="${idx}" title="${escapeHtml(tt('suggestion_attachment_remove') || 'Remove attachment')}">
            ${klausIcon('close')}
          </button>
        </div>
      `
    }
    const ext = deps.fileExtLabel(name)
    return `
      <div class="suggestion-attachment-file">
        <button class="suggestion-attachment-remove suggestion-file-remove" type="button" data-remove-attachment="${idx}" title="${escapeHtml(tt('suggestion_attachment_remove') || 'Remove attachment')}">
          ${klausIcon('close')}
        </button>
        <div class="suggestion-file-card" title="${escapeHtml(name)}">
          <span class="suggestion-file-name">${escapeHtml(name)}</span>
          ${meta ? `<span class="suggestion-file-meta">${escapeHtml(meta)}</span>` : ''}
          <span class="suggestion-file-ext">${escapeHtml(ext)}</span>
        </div>
      </div>
    `
  }).join('')
  listEl.querySelectorAll<HTMLElement>('[data-remove-attachment]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-remove-attachment'))
      if (!Number.isInteger(idx)) return
      attachments.splice(idx, 1)
      renderSuggestionAttachments(listEl, attachments, deps)
    })
  })
  listEl.querySelectorAll<HTMLElement>('[data-preview-screenshot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-preview-screenshot'))
      const attachment = Number.isInteger(idx) ? attachments[idx] : null
      if (attachment?.previewUrl) openImagePreview(attachment.previewUrl)
    })
  })
}

export function openSuggestionDialog(deps: SuggestionDialogDeps) {
  const klausApi = deps.getKlausApi()
  return new Promise((resolve: (v?: unknown) => void) => {
    const root = document.getElementById('klaus-dialog-root') || document.body
    const overlay = document.createElement('div')
    const attachments: FeedbackAttachment[] = []
    overlay.className = 'klaus-dialog-overlay suggestion-dialog-overlay'
    overlay.innerHTML = `
      <div class="klaus-dialog-backdrop"></div>
      <div class="klaus-dialog-card suggestion-dialog-card" role="dialog" aria-modal="true">
        <div class="klaus-dialog-title">${escapeHtml(tt('suggestion_title') || 'Submit suggestion')}</div>
        <div class="klaus-dialog-message suggestion-dialog-message">${escapeHtml(tt('suggestion_prompt') || 'Tell the Klaus team what you would like improved.')}</div>
        <textarea class="klaus-dialog-input klaus-dialog-textarea suggestion-dialog-textarea" id="suggestion-description" placeholder="${escapeHtml(tt('suggestion_placeholder') || 'What should Klaus improve?')}"></textarea>
        <div class="suggestion-attachment-actions">
          <button class="suggestion-action-btn" type="button" data-add-attachments>
            ${klausIcon('suggestion-action-btn')}
            <span>${escapeHtml(tt('suggestion_add_attachment') || 'Add attachment')}</span>
          </button>
          <button class="suggestion-action-btn" type="button" data-add-screenshot>
            ${klausIcon('suggestion-action-btn-2')}
            <span>${escapeHtml(tt('suggestion_add_screenshot') || 'Add screenshot')}</span>
          </button>
        </div>
        <div class="suggestion-attachment-list"></div>
        <div class="suggestion-form-error" aria-live="polite"></div>
        <div class="klaus-dialog-footer suggestion-dialog-footer">
          <button class="klaus-dialog-btn klaus-dialog-cancel" type="button">${escapeHtml(tt('cancel') || 'Cancel')}</button>
          <button class="klaus-dialog-btn klaus-dialog-confirm" type="button">${escapeHtml(tt('suggestion_submit') || 'Submit')}</button>
        </div>
      </div>
    `
    root.appendChild(overlay)
    requestAnimationFrame(() => overlay.classList.add('active'))

    const textarea = overlay.querySelector<HTMLTextAreaElement>('#suggestion-description')
    const errorEl = overlay.querySelector('.suggestion-form-error')
    const listEl = overlay.querySelector('.suggestion-attachment-list')
    const addAttachmentsBtn = overlay.querySelector('[data-add-attachments]')
    const addScreenshotBtn = overlay.querySelector('[data-add-screenshot]')
    renderSuggestionAttachments(listEl as HTMLElement, attachments, deps)

    let closed = false
    const setError = (message: string) => { if (errorEl) errorEl.textContent = message || '' }
    const close = (value: { description: string; attachments: FeedbackAttachment[] } | null) => {
      if (closed) return
      closed = true
      overlay.classList.remove('active')
      document.removeEventListener('keydown', onKey, true)
      setTimeout(() => overlay.remove(), 160)
      resolve(value)
    }
    const addAttachmentItems = (items: FeedbackAttachment[]) => {
      let errorMessage = ''
      for (const item of items || []) {
        if (!item?.path || attachments.some(existing => existing.path === item.path)) continue
        if (attachments.length >= SUGGESTION_MAX_ATTACHMENTS) {
          errorMessage = (tt('suggestion_attachment_limit') || 'You can attach up to {count} files.')
            .replace('{count}', String(SUGGESTION_MAX_ATTACHMENTS))
          break
        }
        const nextTotal = attachments.reduce((sum, existing) => sum + (Number(existing.size) || 0), 0) + (Number(item.size) || 0)
        if (nextTotal > SUGGESTION_MAX_ATTACHMENT_BYTES) {
          errorMessage = (tt('suggestion_attachment_size_limit') || 'Attachments are limited to {size} total.')
            .replace('{size}', deps.formatFileSize(SUGGESTION_MAX_ATTACHMENT_BYTES))
          continue
        }
        attachments.push({
          path: item.path,
          name: item.name,
          size: item.size,
          contentType: item.contentType,
          previewUrl: item.previewUrl,
          kind: item.kind,
        })
      }
      renderSuggestionAttachments(listEl as HTMLElement, attachments, deps)
      setError(errorMessage)
    }
    const submit = () => {
      const description = String(textarea?.value || '').trim()
      if (!description) {
        setError(tt('suggestion_required') || 'Please describe your suggestion before submitting.')
        textarea?.focus()
        return
      }
      close({
        description,
        attachments: attachments.map((item) => ({
          path: item.path,
          name: item.name,
          size: item.size,
          contentType: item.contentType,
        })),
      })
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close(null)
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        e.stopPropagation()
        submit()
      }
    }

    addAttachmentsBtn?.addEventListener('click', async () => {
      ;(addAttachmentsBtn as HTMLButtonElement).disabled = true
      setError('')
      try {
        const result = await klausApi.feedback.pickAttachments?.()
        if (result?.ok) addAttachmentItems(result.attachments)
        else setError(result?.error || tt('suggestion_attachment_error') || 'Failed to add attachment.')
      } catch (err) {
        setError((err as Error | null)?.message || String(err))
      } finally {
        ;(addAttachmentsBtn as HTMLButtonElement).disabled = false
        textarea?.focus()
      }
    })
    addScreenshotBtn?.addEventListener('click', async () => {
      ;(addScreenshotBtn as HTMLButtonElement).disabled = true
      setError('')
      try {
        overlay.style.visibility = 'hidden'
        await new Promise((res: (v?: unknown) => void) => requestAnimationFrame(() => requestAnimationFrame(res)))
        const result = await klausApi.feedback.captureScreenshot?.()
        overlay.style.visibility = ''
        if (result?.ok && result.attachment) addAttachmentItems([result.attachment])
        else setError(result?.error || tt('suggestion_screenshot_error') || 'Failed to capture screenshot.')
      } catch (err) {
        overlay.style.visibility = ''
        setError((err as Error | null)?.message || String(err))
      } finally {
        overlay.style.visibility = ''
        ;(addScreenshotBtn as HTMLButtonElement).disabled = false
        textarea?.focus()
      }
    })
    overlay.querySelector('.klaus-dialog-backdrop')?.addEventListener('click', () => close(null))
    overlay.querySelector('.klaus-dialog-cancel')?.addEventListener('click', () => close(null))
    overlay.querySelector('.klaus-dialog-confirm')?.addEventListener('click', submit)
    document.addEventListener('keydown', onKey, true)
    setTimeout(() => textarea?.focus(), 0)
  })
}

export interface UserMenuSubmenusDeps {
  getKlausApi: () => typeof window.klaus
}

const USER_SUBMENU_IDS = ['user-menu-lang', 'user-menu-theme', 'user-menu-font']

export function createUserMenuSubmenusController(deps: UserMenuSubmenusDeps) {
  let userMenuOpen = false
  let languageSaveRevision = 0
  let resumeNativeForUserSubmenu: (() => void) | null = null

  function suspendNativeViewsForUserSubmenu() {
    if (resumeNativeForUserSubmenu) return
    const host = window as unknown as Record<string, (() => Promise<void> | void) | undefined>
    const resumes: Array<() => Promise<void> | void> = []
    for (const name of ['Browser', 'Canvas', 'Prototype', 'VideoEditing', 'Ppt', 'Design', 'PhotoEditing', 'MotionGraphics', 'EquityResearch', 'NovelStudio']) {
      const suspend = host[`klausSuspend${name}ForOverlay`]
      const resume = host[`klausResume${name}AfterOverlay`]
      if (typeof suspend !== 'function' || typeof resume !== 'function') continue
      try { void suspend() } catch {}
      resumes.push(resume)
    }
    resumeNativeForUserSubmenu = () => {
      for (const resume of resumes) {
        try { void resume() } catch {}
      }
    }
  }

  function releaseNativeViewsForUserSubmenu() {
    const release = resumeNativeForUserSubmenu
    if (!release) return
    resumeNativeForUserSubmenu = null
    release()
  }

  function closeUserSubmenus() {
    USER_SUBMENU_IDS.forEach((id: string) => {
      const submenu = document.getElementById(id)
      if (!submenu) return
      submenu.classList.remove('open')
      submenu.style.left = ''
      submenu.style.top = ''
      submenu.style.maxHeight = ''
      submenu.style.overflowY = ''
    })
    releaseNativeViewsForUserSubmenu()
  }

  function closeUserMenu() {
    userMenuOpen = false
    document.getElementById('user-menu')?.classList.remove('open')
    document.getElementById('sidebar-user-settings')?.setAttribute('aria-expanded', 'false')
    closeUserSubmenus()
  }
  registerOverlay('user-menu', closeUserMenu)

  function positionUserSubmenu(submenu: HTMLElement, anchor: HTMLElement) {
    submenu.style.maxHeight = ''
    submenu.style.overflowY = ''
    submenu.style.left = '0px'
    submenu.style.top = '0px'
    const rect = submenu.getBoundingClientRect()
    const layout = computeUserSubmenuPosition({
      anchorRect: anchor.getBoundingClientRect(),
      menuRect: document.getElementById('user-menu')?.getBoundingClientRect() ?? null,
      submenuSize: {
        width: rect.width > 0 ? rect.width : submenu.offsetWidth,
        height: rect.height > 0 ? rect.height : submenu.offsetHeight,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      nativeInsetRight: resumeNativeForUserSubmenu ? 0 : readNativeOverlayInsetRight(),
    })
    if (layout.suspendNative) suspendNativeViewsForUserSubmenu()
    submenu.style.left = `${snapToDevicePixel(layout.left)}px`
    submenu.style.top = `${snapToDevicePixel(layout.top)}px`
    submenu.style.maxHeight = layout.maxHeight !== null ? `${snapFloorToDevicePixel(layout.maxHeight)}px` : ''
    submenu.style.overflowY = layout.maxHeight !== null ? 'auto' : ''
  }

  function toggleUserSubmenu(id: string) {
    const submenu = document.getElementById(id)
    if (!submenu) return null
    const wasOpen = submenu.classList.contains('open')
    closeUserSubmenus()
    if (wasOpen) return null
    submenu.classList.add('open')
    return submenu
  }

  function updateLangSubmenuActive(lang: string) {
    const submenu = document.getElementById('user-menu-lang')
    if (submenu) {
      const checkSvg = klausIcon('check', { cls: 'menu-check' })
      submenu.querySelectorAll<HTMLElement>('[data-lang]').forEach((btn) => {
        const isActive = btn.dataset.lang === lang
        btn.classList.toggle('active', isActive)
        const check = btn.querySelector('.menu-check')
        if (isActive && !check) btn.innerHTML += checkSvg
        else if (!isActive && check) check.remove()
      })
    }
  }

  function initLangSubmenu() {
    const klausApi = deps.getKlausApi()
    const submenu = document.getElementById('user-menu-lang')
    if (!submenu) return
    const checkSvg = klausIcon('check', { cls: 'menu-check' })
    submenu.innerHTML = `
    <button class="user-menu-item${window.currentLang === 'en' ? ' active' : ''}" data-lang="en"><span>English</span>${window.currentLang === 'en' ? checkSvg : ''}</button>
    <button class="user-menu-item${window.currentLang === 'zh' ? ' active' : ''}" data-lang="zh"><span>中文</span>${window.currentLang === 'zh' ? checkSvg : ''}</button>
  `
    submenu.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-lang]')
      if (btn) {
        const lang = (btn as HTMLElement).dataset.lang
        if (!lang || lang === window.currentLang) return
        const previous = window.currentLang || 'zh'
        const revision = ++languageSaveRevision
        setLanguage(lang)
        updateLangSubmenuActive(lang)
        void Promise.resolve(klausApi?.settings?.kv?.set?.('language', lang)).then((result: any) => {
          if (result?.ok === false || result?.error) throw new Error(result?.error || tt('preferences_save_failed'))
        }).catch((error: any) => {
          if (revision !== languageSaveRevision) return
          setLanguage(previous)
          updateLangSubmenuActive(previous)
          showToast(error?.message || tt('preferences_save_failed'))
        })
      }
    })
  }

  function themeChoiceIcon(choice: string) {
    if (choice === 'dark') return `${klausIcon('chat-theme-choice')}`
    if (choice === 'system') return `${klausIcon('chat-theme-choice-2')}`
    return `${klausIcon('chat-theme-choice-3')}`
  }

  async function renderThemeSubmenu() {
    const submenu = document.getElementById('user-menu-theme')
    if (!submenu) return
    const pref = await window.ensureAppearancePreferences?.()
    const choice = pref.themeChoice
    const check = klausIcon('check', { cls: 'menu-check' })
    const choices = ['light', 'dark', 'system'].map((item) => `
    <button class="user-menu-item${item === choice ? ' active' : ''}" data-theme-mode="${item}">${themeChoiceIcon(item)}<span>${tt(item)}</span>${check}</button>`).join('')
    submenu.innerHTML = choices
  }

  async function syncThemeSubmenuActive() {
    const submenu = document.getElementById('user-menu-theme')
    if (!submenu) return
    const pref = await window.ensureAppearancePreferences?.()
    submenu.querySelectorAll<HTMLElement>('[data-theme-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeMode === pref.themeChoice)
    })
  }

  function fontStepperRow(field: string, label: string) {
    return `<div class="user-menu-row" data-font-row="${field}">
    <span>${escapeHtml(label)}</span>
    <span class="font-stepper">
      <button type="button" data-font-field="${field}" data-font-step="-1" aria-label="-">${klausIcon('minus')}</button>
      <span class="font-stepper-value"></span>
      <button type="button" data-font-field="${field}" data-font-step="1" aria-label="+">${klausIcon('plus')}</button>
    </span>
  </div>`
  }

  async function syncFontSubmenu() {
    const submenu = document.getElementById('user-menu-font')
    if (!submenu) return
    const pref = await window.ensureAppearancePreferences?.()
    submenu.querySelectorAll<HTMLElement>('[data-font-row]').forEach((row) => {
      const spec = window.KLAUS_APPEARANCE_FONT_FIELDS![row.dataset.fontRow!]
      const value = pref[row.dataset.fontRow!]
      const valueEl = row.querySelector('.font-stepper-value')
      if (valueEl) valueEl.textContent = String(value)
      row.querySelectorAll<HTMLButtonElement>('[data-font-step]').forEach((btn) => {
        btn.disabled = Number(btn.dataset.fontStep) < 0 ? value <= spec.min : value >= spec.max
      })
    })
  }

  async function renderFontSubmenu() {
    const submenu = document.getElementById('user-menu-font')
    if (!submenu) return
    submenu.innerHTML = [
      fontStepperRow('uiFontSize', tt('appearance_ui_font_size')),
      fontStepperRow('codeFontSize', tt('appearance_code_font_size')),
    ].join('')
    await syncFontSubmenu()
  }

  return {
    isUserMenuOpen: () => userMenuOpen,
    setUserMenuOpen: (next: boolean) => { userMenuOpen = next },
    closeUserSubmenus,
    closeUserMenu,
    positionUserSubmenu,
    toggleUserSubmenu,
    initLangSubmenu,
    updateLangSubmenuActive,
    renderThemeSubmenu,
    syncThemeSubmenuActive,
    renderFontSubmenu,
    syncFontSubmenu,
  }
}

export type SessionContextSubmenuEntry =
  | { kind: 'divider' }
  | {
      kind: 'item'
      label: string
      checked?: boolean
      dataAttr?: Record<string, string>
      onClick: () => void
    }

export interface SessionContextMenuDeps {
  closeWorkspaceContextMenu: () => void
  isWorktreeSessionWorkdir: (workdir: string | null | undefined) => boolean
  isPinnedSession: (session: SessionInfo) => boolean
  parseDeviceIdentity: (id: string) => unknown
  isChatOwnedSidebarSession: (session: SessionInfo) => boolean
  workspaceContainerKey: (id: string) => string
  sessionProjectKey: (session: SessionInfo) => string | null
  listLocalProjectsForMenu: () => Array<{ key: string; name: string; isWorkspace?: boolean }>
  isWorkspaceStateKey: (key: string) => boolean
  projectWorkdirComparisonKey: (key: string) => string
  moveSessionToProjectInteractive: (sessionId: string, projectKey: string | null) => Promise<void> | void
  openProjectEditorModal: (existing: any, onSaved?: (projectKey: string) => void | Promise<void>) => Promise<void> | void
  currentThreadSectionPlacement: (session: SessionInfo) => string
  getSidebarCustomSections: () => Array<{ id: string; name: string }>
  customSectionKey: (id: string) => string
  moveThreadToSidebarSection: (sessionId: string, sectionKey: string) => void
  openCustomSectionModal: (existing: any, onCreated: (created: { id: string; name: string }) => void) => void
  attachSidebarSubmenu: (
    menu: HTMLElement,
    label: string,
    entries: SessionContextSubmenuEntry[],
    onClose: () => void,
    options?: { iconHtml?: string; itemClassName?: string; dataSubmenu?: string },
  ) => HTMLElement
  projectFolderIconSvg: () => string
  runSessionContextAction: (action: string, session: SessionInfo, row: HTMLElement | null, initialTitle?: string) => Promise<void>
  startSidebarSessionRename: (id: string, row: HTMLElement | null, initialTitle?: string) => void
  submitDebugReport: (sessionId: string) => Promise<void>
  archiveSessionFromMenu: (id: string) => Promise<void>
  deleteSession: (id: string) => Promise<void>
  sessionActionErrorText: (error: unknown, fallbackKey: string) => string
  effectiveViewportRight: (anchorX?: number) => number
}

function sessionMenuItemIconSvg(action: string) {
  const known = ['rename', 'pin', 'unpin', 'export', 'copy-id', 'fork', 'worktree-reveal', 'report', 'archive', 'delete']
  return known.includes(action) ? klausIcon(`session-menu-${action}`) : ''
}

export function createSessionContextMenuController(deps: SessionContextMenuDeps) {
  let sessionContextMenu: HTMLElement | null = null
  let sessionContextMenuCleanup: (() => void) | null = null
  let sessionContextRow: HTMLElement | null = null
  let sessionContextInitialTitle: string | undefined = undefined

  function closeSessionContextMenu() {
    sessionContextMenuCleanup?.()
    sessionContextMenuCleanup = null
    sessionContextMenu?.remove()
    sessionContextMenu = null
    sessionContextRow?.classList.remove('session-row-context')
    sessionContextRow = null
    sessionContextInitialTitle = undefined
  }

  function showSessionContextMenu(
    e: MouseEvent | { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
    session: SessionInfo | null,
    row: HTMLElement | null,
    initialTitleOverride?: string,
    pending?: PendingComposerSubmission,
  ) {
    e.preventDefault()
    e.stopPropagation()
    closeSessionContextMenu()
    deps.closeWorkspaceContextMenu()
    sessionContextRow = row
    sessionContextInitialTitle = initialTitleOverride
    row?.classList.add('session-row-context')

    const menu = document.createElement('div')
    menu.className = 'workspace-context-menu session-context-menu'
    menu.setAttribute('role', 'menu')
    const isRust = true
    const isWorktree = deps.isWorktreeSessionWorkdir(session?.workdir)
    const items = !session ? [
      ['rename', tt('session_menu_rename')],
      ['report', tt('debug_report_tooltip')],
      ['archive', tt('session_menu_archive')],
      ['delete', tt('session_menu_delete'), 'danger'],
    ] : session.archived
      ? [
          ['export', tt('session_menu_export')],
          ['copy-id', tt('session_menu_copy_id')],
          ...(isRust ? [['fork', tt('session_menu_fork')]] : []),
          ['delete', tt('session_menu_delete'), 'danger'],
        ]
      : [
          ['rename', tt('session_menu_rename')],
          [deps.isPinnedSession(session) ? 'unpin' : 'pin', tt(deps.isPinnedSession(session) ? 'session_menu_unpin' : 'session_menu_pin')],
          ['export', tt('session_menu_export')],
          ['copy-id', tt('session_menu_copy_id')],
          ...(isRust ? [['fork', tt('session_menu_fork')]] : []),
          ...(isWorktree ? [['worktree-reveal', tt('session_menu_worktree_reveal')]] : []),
          ['report', tt('debug_report_tooltip')],
          ['archive', tt('session_menu_archive')],
          ['delete', tt('session_menu_delete'), 'danger'],
        ]
    menu.innerHTML = items.map(([action, label, tone]) =>
      `<button type="button" role="menuitem" data-action="${action}" class="${tone === 'danger' ? 'danger' : ''}"><span class="menu-item-icon">${sessionMenuItemIconSvg(action)}</span><span class="menu-item-label">${escapeHtml(label)}</span></button>`
    ).join('')

    const isLocalActiveChat = !!session
      && !session.archived
      && !deps.parseDeviceIdentity(session.id)
      && deps.isChatOwnedSidebarSession(session)

    if (isLocalActiveChat && session) {
      const pinAnchor = menu.querySelector('button[data-action="pin"], button[data-action="unpin"]')
      const currentProjKey = session.workspaceId
        ? deps.workspaceContainerKey(session.workspaceId)
        : deps.sessionProjectKey(session)
      const localProjects = deps.listLocalProjectsForMenu()
      const projectEntries: SessionContextSubmenuEntry[] = [
        ...localProjects.map((proj): SessionContextSubmenuEntry => {
          const isCurrent = !!currentProjKey && (
            proj.key === currentProjKey
            || (!proj.isWorkspace && !deps.isWorkspaceStateKey(currentProjKey) && deps.projectWorkdirComparisonKey(proj.key) === deps.projectWorkdirComparisonKey(currentProjKey))
          )
          return {
            kind: 'item',
            label: proj.name,
            checked: isCurrent,
            dataAttr: { 'data-move-session-project': proj.key },
            onClick: () => {
              if (!isCurrent) void deps.moveSessionToProjectInteractive(session.id, proj.key)
            },
          }
        }),
        ...(currentProjKey
          ? [
              ...(localProjects.length > 0 ? [{ kind: 'divider' as const }] : []),
              {
                kind: 'item' as const,
                label: tt('session_menu_remove_from_project'),
                dataAttr: { 'data-move-session-project': '' },
                onClick: () => { void deps.moveSessionToProjectInteractive(session.id, null) },
              },
            ]
          : []),
        ...(localProjects.length > 0 || currentProjKey ? [{ kind: 'divider' as const }] : []),
        {
          kind: 'item',
          label: tt('session_menu_new_project_and_move'),
          dataAttr: { 'data-move-session-new-project': '' },
          onClick: () => {
            void deps.openProjectEditorModal(null, async (createdProjectKey) => {
              await deps.moveSessionToProjectInteractive(session.id, createdProjectKey)
            })
          },
        },
      ]

      const sectionPlacement = deps.currentThreadSectionPlacement(session)
      const defaultSectionLabel = currentProjKey ? tt('projects') : tt('recent_chats')
      const sectionEntries: SessionContextSubmenuEntry[] = [
        {
          kind: 'item',
          label: tt('pinned_chats'),
          checked: sectionPlacement === 'pinned',
          dataAttr: { 'data-move-session-section': 'pinned' },
          onClick: () => deps.moveThreadToSidebarSection(session.id, 'pinned'),
        },
        ...deps.getSidebarCustomSections().map((sec): SessionContextSubmenuEntry => {
          const secKey = deps.customSectionKey(sec.id)
          return {
            kind: 'item',
            label: sec.name,
            checked: sectionPlacement === secKey,
            dataAttr: { 'data-move-session-section': secKey },
            onClick: () => deps.moveThreadToSidebarSection(session.id, secKey),
          }
        }),
        {
          kind: 'item',
          label: defaultSectionLabel,
          checked: sectionPlacement === 'default',
          dataAttr: { 'data-move-session-section': 'recent' },
          onClick: () => deps.moveThreadToSidebarSection(session.id, 'recent'),
        },
        { kind: 'divider' },
        {
          kind: 'item',
          label: tt('sidebar_new_section'),
          onClick: () => deps.openCustomSectionModal(null, (created) => {
            deps.moveThreadToSidebarSection(session.id, deps.customSectionKey(created.id))
          }),
        },
      ]

      const moveProjBtn = deps.attachSidebarSubmenu(menu, tt('session_menu_move_to_project'), projectEntries, closeSessionContextMenu, {
        iconHtml: deps.projectFolderIconSvg(),
        itemClassName: '',
        dataSubmenu: 'session-move-project',
      })
      const moveSecBtn = deps.attachSidebarSubmenu(menu, tt('session_menu_move_to_section'), sectionEntries, closeSessionContextMenu, {
        iconHtml: klausIcon('tc-cover-bookmark'),
        itemClassName: '',
        dataSubmenu: 'session-move-section',
      })
      if (pinAnchor && pinAnchor.nextSibling) {
        const ref = pinAnchor.nextSibling
        menu.insertBefore(moveProjBtn, ref)
        menu.insertBefore(moveSecBtn, ref)
      }
    }

    ;(ensureFloatingRoot(document) ?? document.body).appendChild(menu)
    sessionContextMenu = menu

    for (const btn of menu.querySelectorAll('button[data-action]')) {
      btn.addEventListener('click', async (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        const action = (btn as HTMLElement).dataset.action
        const targetRow = sessionContextRow
        const targetInitialTitle = sessionContextInitialTitle
        closeSessionContextMenu()
        try {
          if (session) await deps.runSessionContextAction(action as string, session, targetRow, targetInitialTitle)
          else if (pending) {
            const id = pending.sessionId || pending.viewId
            if (action === 'rename') deps.startSidebarSessionRename(id, targetRow, targetInitialTitle)
            else if (action === 'report') await deps.submitDebugReport('')
            else if (action === 'archive') await deps.archiveSessionFromMenu(id)
            else if (action === 'delete') await deps.deleteSession(id)
          }
        } catch (error) {
          await window.klausDialog.alert(deps.sessionActionErrorText((error as Error | null)?.message || error, 'session_action_failed'))
        }
      })
    }

    positionFloatingAtPoint({ x: e.clientX, y: e.clientY }, menu, { margin: 8 })

    const onPointerDown = (ev: PointerEvent) => {
      if (menu.contains(ev.target as Node) || !!(ev.target as HTMLElement | null)?.closest?.('.sidebar-submenu-panel')) return
      closeSessionContextMenu()
    }
    const onKeyDown = (ev: KeyboardEvent) => { if (ev.key === 'Escape') closeSessionContextMenu() }
    const onClose = () => closeSessionContextMenu()
    setTimeout(() => {
      if (sessionContextMenu !== menu) return
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('resize', onClose, true)
      document.addEventListener('scroll', onClose, true)
      sessionContextMenuCleanup = () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('resize', onClose, true)
        document.removeEventListener('scroll', onClose, true)
      }
    }, 0)
  }

  function showPendingSubmissionContextMenu(
    event: MouseEvent,
    pending: PendingComposerSubmission,
    row: HTMLElement | null,
    initialTitleOverride?: string,
  ) {
    showSessionContextMenu(event, null, row, initialTitleOverride, pending)
  }

  return {
    isSessionContextMenuOpen: () => !!sessionContextMenu,
    closeSessionContextMenu,
    showSessionContextMenu,
    showPendingSubmissionContextMenu,
  }
}
