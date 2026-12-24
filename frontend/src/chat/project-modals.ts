import { readClipboardText, writeClipboardText } from '../clipboard'
import { tt } from '../app/i18n'
import { escapeHtml } from '../app/ui-shared'
import { icon as klausIcon } from '../icons'
import { buildMcpServerConfig, formatMcpCommandLine } from '../pages/mcp/server-form'
import { extractLocalFilePath, hideGlobalDropOverlay } from './composer/file-drop'
import mcpStyles from '../pages/mcp/mcp.module.css'

export type ProjectEditorTarget =
  | { kind: 'workspace'; id: string; name: string; roots: string[] }
  | { kind: 'bare'; path: string; name: string }

export type ProjectMenuEntry = {
  key?: string
  workdir: string
  name: string
  hostId?: string | null
  isWorkspace?: boolean
  workspaceId?: string | null
}

export type ProjectModalsSubmenuEntry =
  | { kind: 'divider' }
  | {
      kind: 'item'
      label: string
      checked?: boolean
      dataAttr?: Record<string, string>
      onClick: () => void
    }

export interface ProjectModalsDeps {
  getKlausApi: () => typeof window.klaus
  getBtnWorkdir: () => HTMLElement | null
  getProjectRoots: () => string[]
  getProjectWorkspaces: () => Array<{ id: string; name: string; roots: string[] }>
  getSidebarCustomSections: () => Array<{ id: string; name: string }>
  refreshProjectWorkspaces: (opts: { render?: boolean; refreshWorkdir?: boolean }) => Promise<void>
  normalizeProjectWorkdir: (raw: string | null | undefined) => string | null
  isSshProjectWorkdir: (workdir: string | null | undefined) => boolean
  projectWorkdirComparisonKey: (workdir: string) => string
  workdirDisplayName: (workdir: string) => string
  basenameOf: (path: string) => string
  workspaceContainerKey: (id: string) => string
  workspaceIdFromKey: (key: string) => string | null
  workspaceById: (id: string, hostId: string | null) => { id: string; name: string; roots: string[] } | null
  deviceProjectKey: (hostId: string, workdir: string) => string
  parseFolderGroupKey: (key: string) => unknown
  pickProjectWorkdirs: () => Promise<string[]>
  updateSessionInList: () => Promise<void>
  renderSessionList: () => void
  refreshWorkdirButton: () => Promise<void> | void
  canEditProjectForCurrentConversation: () => boolean
  setProjectForCurrentNewConversation: (workdir: string | null) => Promise<void>
  setWorkspaceForCurrentNewConversation: (workspaceId: string | null) => Promise<void>
  removeWorkspaceProject: (ws: { id: string; name: string; roots: string[] }) => Promise<void>
  removeProject: (project: { key?: string; workdir: string; name: string; hostId?: string | null }) => Promise<void>
  currentEditableProjectWorkdir: () => string | null
  currentEditableWorkspaceId: () => string | null
  currentComposerHostId: () => string | null | undefined
  remoteProjectRowsForHost: (hostId: string) => Array<{ name?: string; workdir: string }>
  projectRowsFromSessions: () => Array<{ name?: string; workdir: string }>
  hasRemoteHostProjectRegistry: (hostId: string) => boolean
  refreshRemoteHostProjects: (hostId: string) => Promise<void> | void
  remoteHostWorkspaces: (hostId: string) => Array<{ id: string; name: string; roots: string[] }>
  addProjectFromProjectPicker: () => Promise<void>
  connectRemoteDeviceFromProjectPicker: (overrideHostId?: string | null) => Promise<void>
  connectSshFromProjectPicker: () => Promise<void>
  hideSlashMenu: () => void
  hideComposerPlusMenu: () => void
  closeMainModelMenu: () => void
  effectiveViewportRight: (anchorX?: number) => number
  closeProjectMenu: () => void
  projectGroupSessionIds: (targetKey: string) => string[]
  isSidebarSessionCompleteUnread: (sessionId: string) => boolean
  startProjectNewChat: (targetKey: string) => Promise<void> | void
  currentProjectSectionPlacement: (targetKey: string) => string
  moveProjectToSidebarSection: (targetKey: string, sectionKey: string) => void
  customSectionKey: (id: string) => string
  openCustomSectionModal: (existing: any, onCreated: (created: { id: string; name: string }) => void) => void
  attachSidebarSubmenu: (
    menu: HTMLElement,
    label: string,
    entries: ProjectModalsSubmenuEntry[],
    onClose: () => void,
    options?: { iconHtml?: string; itemClassName?: string; dataSubmenu?: string },
  ) => HTMLElement
  markSessionsReadInGroup: (sessionIds: string[]) => void
  archiveSessionsInGroup: (projectName: string, sessionIds: string[]) => void
  getCachedDeviceHosts: () => Array<{ id: string; name?: string; status?: string }>
  reconnectSidebarRemoteDevice: (hostId: string) => Promise<void> | void
  attachSidebarMenuChrome: (menu: HTMLElement, anchor: HTMLElement, point: { x: number; y: number } | null) => void
  icons: {
    folder: () => string
    workspace: () => string
    ssh: () => string
    search: () => string
    add: () => string
    noProject: () => string
    pickerCheck: () => string
  }
}

export function createProjectModalsController(deps: ProjectModalsDeps) {
  let projectPickerEl: HTMLElement | null = null
  let projectPickerCloseHandlers: {
    onPointerDown: (e: PointerEvent) => void
    onKeyDown: (e: KeyboardEvent) => void
    onClose: () => void
  } | null = null
  let projectPickerSearch = ''
  let projectPickerReadOnly = false

  function closeProjectPicker() {
    if (projectPickerCloseHandlers) {
      document.removeEventListener('pointerdown', projectPickerCloseHandlers.onPointerDown, true)
      document.removeEventListener('keydown', projectPickerCloseHandlers.onKeyDown, true)
      window.removeEventListener('resize', projectPickerCloseHandlers.onClose, true)
      document.removeEventListener('scroll', projectPickerCloseHandlers.onClose, true)
    }
    projectPickerCloseHandlers = null
    projectPickerEl?.remove()
    projectPickerEl = null
    projectPickerSearch = ''
    const btnWorkdir = deps.getBtnWorkdir()
    btnWorkdir?.classList.remove('open')
    btnWorkdir?.setAttribute('aria-expanded', 'false')
  }

  function positionProjectPicker() {
    const btnWorkdir = deps.getBtnWorkdir()
    if (!projectPickerEl || !btnWorkdir) return
    const rect = btnWorkdir.getBoundingClientRect()
    projectPickerEl.style.left = `${Math.max(8, rect.left)}px`
    projectPickerEl.style.top = `${Math.max(8, rect.bottom + 8)}px`
    requestAnimationFrame(() => {
      const currentBtn = deps.getBtnWorkdir()
      if (!projectPickerEl || !currentBtn) return
      const panel = projectPickerEl.getBoundingClientRect()
      const anchor = currentBtn.getBoundingClientRect()
      const left = Math.min(Math.max(8, anchor.left), Math.max(8, deps.effectiveViewportRight(anchor.left) - panel.width - 8))
      const topAbove = anchor.top - panel.height - 8
      const topBelow = anchor.bottom + 8
      const top = topAbove >= 8
        ? topAbove
        : Math.min(topBelow, Math.max(8, window.innerHeight - panel.height - 8))
      projectPickerEl.style.left = `${left}px`
      projectPickerEl.style.top = `${top}px`
    })
  }

  function projectPickerItems() {
    const query = projectPickerSearch.trim().toLowerCase()
    const current = deps.currentEditableProjectWorkdir()
    const hostId = deps.currentComposerHostId()
    const items = hostId ? deps.remoteProjectRowsForHost(hostId) : deps.projectRowsFromSessions()
    if (hostId && !deps.hasRemoteHostProjectRegistry(hostId)) {
      void deps.refreshRemoteHostProjects(hostId)
    }
    if (!query) return items
    return items.filter(project => {
      const name = String(project.name || '').toLowerCase()
      const workdir = String(project.workdir || '').toLowerCase()
      return name.includes(query) || workdir.includes(query)
    }).sort((a, b) => {
      const aSelected = deps.normalizeProjectWorkdir(a.workdir) === current
      const bSelected = deps.normalizeProjectWorkdir(b.workdir) === current
      if (aSelected !== bSelected) return aSelected ? -1 : 1
      return 0
    })
  }

  function focusProjectPickerSearch(caret = projectPickerSearch.length) {
    const input = projectPickerEl?.querySelector('.project-picker-search input')
    if (!input) return
    ;(input as HTMLElement | null)?.focus()
    const nextCaret = Math.max(0, Math.min(Number(caret) || 0, (input as HTMLInputElement).value.length))
    try { (input as HTMLInputElement).setSelectionRange(nextCaret, nextCaret) } catch {}
  }

  async function openProjectEditorModal(
    existing: ProjectEditorTarget | null,
    onSavedProject?: (projectKey: string) => void | Promise<void>,
  ) {
    const klausApi = deps.getKlausApi()
    await deps.refreshProjectWorkspaces({ render: false, refreshWorkdir: false })
    const isEdit = !!existing
    let name = existing?.name || ''
    const selected: string[] = (
      existing?.kind === 'workspace'
        ? existing.roots
        : existing?.kind === 'bare' && existing.path
          ? [existing.path]
          : []
    )
      .map((r) => deps.normalizeProjectWorkdir(r))
      .filter((r): r is string => !!r)

    const modal = document.createElement('div')
    modal.className = 'kls-modal-overlay'
    modal.setAttribute('data-project-editor-modal', isEdit ? 'edit' : 'create')
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    function close() { modal.remove(); document.removeEventListener('keydown', onKey, true) }

    function render() {
      const available = deps.getProjectRoots()
        .map((r) => deps.normalizeProjectWorkdir(r))
        .filter((r): r is string => !!r && !deps.isSshProjectWorkdir(r) && !selected.some(s => deps.projectWorkdirComparisonKey(s) === deps.projectWorkdirComparisonKey(r)))
      const selectedHtml = selected.length
        ? selected.map((root, i) => `
        <div class="kls-project-folder-row" data-project-folder-row="${escapeHtml(root)}">
          <span class="project-picker-icon">${deps.icons.folder()}</span>
          <div class="kls-project-folder-info">
            <div class="kls-project-folder-name">${escapeHtml(deps.workdirDisplayName(root))}</div>
            <div class="kls-project-folder-path">${escapeHtml(root)}</div>
          </div>
          ${i === 0
            ? `<span class="kls-project-primary-badge" data-primary-badge="">${escapeHtml(tt('project_modal_primary_badge'))}</span>`
            : `<button type="button" class="kls-project-make-primary" data-make-primary="${escapeHtml(root)}">${escapeHtml(tt('project_modal_make_primary'))}</button>`}
          <button type="button" class="kls-modal-close" data-folder-remove="${escapeHtml(root)}" aria-label="${escapeHtml(tt('project_menu_remove'))}">${klausIcon('close', { size: 14 })}</button>
        </div>`).join('')
        : ''
      const availableHtml = available.map((root) => `
      <button type="button" class="project-picker-item" data-folder-select="${escapeHtml(root)}" style="display:flex;align-items:center;gap:8px;width:100%;text-align:left">
        <span class="project-picker-icon">${deps.icons.folder()}</span>
        <span class="project-picker-label">${escapeHtml(deps.workdirDisplayName(root))}</span>
      </button>`).join('')
      modal.innerHTML = `
      <div class="kls-modal">
        <div class="kls-modal-head">
          <div>
            <h3 class="kls-modal-title">${escapeHtml(isEdit ? tt('project_modal_edit_title') : tt('project_modal_create_title'))}</h3>
            <p class="kls-modal-subtitle">${escapeHtml(tt('project_modal_subtitle'))}</p>
          </div>
          <button type="button" class="kls-modal-close" data-close aria-label="${escapeHtml(tt('sidebar_section_cancel'))}">${klausIcon('close', { size: 18 })}</button>
        </div>
        <div class="kls-modal-body">
          <div class="kls-field">
            <label class="kls-field-label" for="project-modal-name">${escapeHtml(tt('project_modal_name_label'))}</label>
            <input class="kls-input" id="project-modal-name" placeholder="${escapeHtml(tt('project_modal_name_placeholder'))}" value="${escapeHtml(name)}">
          </div>
          <div class="kls-field">
            <label class="kls-field-label">${escapeHtml(tt('project_modal_folders_label'))}</label>
            <div class="kls-field-hint" style="margin-bottom:8px">${escapeHtml(tt('project_modal_folders_hint'))}</div>
            ${selectedHtml ? `<div style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px">${selectedHtml}</div>` : ''}
            <div class="kls-project-modal-dropzone" id="project-modal-dropzone">
              <div class="kls-project-modal-empty">${escapeHtml(selected.length === 0 ? tt('project_modal_no_folders') : tt('project_modal_drop_hint'))}</div>
              <button type="button" class="kls-submit-btn kls-submit-secondary kls-project-add-folder-btn" id="project-modal-add-folder">${escapeHtml(tt('project_modal_add_folder'))}</button>
            </div>
            ${availableHtml ? `<div class="project-picker-section-label" style="margin-top:8px">${escapeHtml(tt('workspace_available_label'))}</div><div class="project-picker-list">${availableHtml}</div>` : ''}
          </div>
        </div>
        <div class="kls-modal-foot" style="display:flex;gap:8px;justify-content:flex-end;align-items:center">
          ${isEdit ? `<button type="button" class="kls-submit-btn kls-submit-danger-ghost" id="project-modal-delete" style="margin-right:auto">${escapeHtml(tt('project_menu_remove'))}</button>` : ''}
          <button type="button" class="kls-submit-btn kls-submit-secondary" data-close>${escapeHtml(tt('sidebar_section_cancel'))}</button>
          <button type="button" class="kls-submit-btn" id="project-modal-submit">${escapeHtml(isEdit ? tt('project_modal_save_submit') : tt('project_modal_create_submit'))}</button>
        </div>
      </div>`

      modal.querySelector<HTMLInputElement>('#project-modal-name')?.addEventListener('input', (e) => {
        name = (e.target as HTMLInputElement).value
      })
      modal.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', close))
      modal.querySelectorAll<HTMLButtonElement>('[data-folder-select]').forEach((btn) => btn.addEventListener('click', () => {
        const root = deps.normalizeProjectWorkdir(btn.getAttribute('data-folder-select') || '')
        if (root && !selected.some(s => deps.projectWorkdirComparisonKey(s) === deps.projectWorkdirComparisonKey(root))) {
          selected.push(root)
          if (!name.trim() && selected.length === 1) name = deps.basenameOf(root) || root
        }
        render()
      }))
      modal.querySelectorAll<HTMLButtonElement>('[data-folder-remove]').forEach((btn) => btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const root = btn.getAttribute('data-folder-remove') || ''
        const idx = selected.indexOf(root)
        if (idx >= 0) selected.splice(idx, 1)
        render()
      }))
      modal.querySelectorAll<HTMLButtonElement>('[data-make-primary]').forEach((btn) => btn.addEventListener('click', (e) => {
        e.stopPropagation()
        const root = btn.getAttribute('data-make-primary') || ''
        const idx = selected.indexOf(root)
        if (idx > 0) {
          selected.splice(idx, 1)
          selected.unshift(root)
        }
        render()
      }))
      modal.querySelector('#project-modal-add-folder')?.addEventListener('click', async () => {
        for (const added of await deps.pickProjectWorkdirs()) {
          if (!selected.some(s => deps.projectWorkdirComparisonKey(s) === deps.projectWorkdirComparisonKey(added))) {
            selected.push(added)
            if (!name.trim() && selected.length === 1) name = deps.basenameOf(added) || added
          }
        }
        render()
      })

      const dropzone = modal.querySelector<HTMLElement>('#project-modal-dropzone')
      if (dropzone) {
        dropzone.addEventListener('dragover', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          hideGlobalDropOverlay()
          dropzone.classList.add('is-dragover')
        })
        dropzone.addEventListener('dragleave', () => {
          dropzone.classList.remove('is-dragover')
        })
        dropzone.addEventListener('drop', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          hideGlobalDropOverlay()
          dropzone.classList.remove('is-dragover')
          const files = Array.from(ev.dataTransfer?.files || [])
          let changed = false
          for (const f of files) {
            const rawPath = extractLocalFilePath(f, klausApi.chat?.localFilePath)
            const norm = deps.normalizeProjectWorkdir(rawPath || null)
            if (norm && !selected.some(s => deps.projectWorkdirComparisonKey(s) === deps.projectWorkdirComparisonKey(norm))) {
              selected.push(norm)
              if (!name.trim() && selected.length === 1) name = deps.basenameOf(norm) || norm
              changed = true
            }
          }
          if (changed) render()
        })
      }

      modal.querySelector('#project-modal-submit')?.addEventListener('click', async () => {
        const trimmedName = name.trim()
        if (selected.length === 0 && !trimmedName) {
          await window.klausDialog.alert(tt('project_modal_name_required'))
          return
        }
        const effectiveName = trimmedName || (selected[0] ? (deps.basenameOf(selected[0]) || selected[0]) : 'Project')
        try {
          if (existing?.kind === 'bare') {
            if (selected.length === 1 && deps.projectWorkdirComparisonKey(selected[0]!) === deps.projectWorkdirComparisonKey(existing.path)) {
              const res = await klausApi.projects.add(selected[0]!, effectiveName)
              if (res?.error) { await window.klausDialog.alert(String(res.error)); return }
              await deps.refreshProjectWorkspaces({ render: true, refreshWorkdir: true })
              close()
              await onSavedProject?.(selected[0]!)
              return
            }
            const res = await klausApi.workspaces.save({
              name: effectiveName,
              roots: selected,
              replaceProjectPath: existing.path,
            })
            if (res?.error) { await window.klausDialog.alert(String(res.error)); return }
            const savedId = typeof res?.id === 'string' ? res.id : null
            await Promise.all([
              deps.refreshProjectWorkspaces({ render: false, refreshWorkdir: false }),
              deps.updateSessionInList(),
            ])
            deps.renderSessionList()
            void deps.refreshWorkdirButton()
            close()
            if (savedId) await onSavedProject?.(deps.workspaceContainerKey(savedId))
            return
          }

          if (existing?.kind === 'workspace') {
            const res = await klausApi.workspaces.save({
              id: existing.id,
              name: effectiveName,
              roots: selected,
            })
            if (res?.error) { await window.klausDialog.alert(String(res.error)); return }
            const savedId = typeof res?.id === 'string' ? res.id : existing.id
            await Promise.all([
              deps.refreshProjectWorkspaces({ render: false, refreshWorkdir: false }),
              deps.updateSessionInList(),
            ])
            deps.renderSessionList()
            void deps.refreshWorkdirButton()
            close()
            await onSavedProject?.(deps.workspaceContainerKey(savedId))
            return
          }

          if (selected.length === 1) {
            const folder = selected[0]!
            const res = await klausApi.projects.add(folder, trimmedName || undefined)
            if (res?.error) { await window.klausDialog.alert(String(res.error)); return }
            await deps.refreshProjectWorkspaces({ render: true, refreshWorkdir: false })
            close()
            if (onSavedProject) {
              await onSavedProject(folder)
            } else if (deps.canEditProjectForCurrentConversation()) {
              await deps.setProjectForCurrentNewConversation(folder)
            }
            return
          }

          const res = await klausApi.workspaces.save({
            name: effectiveName,
            roots: selected,
          })
          if (res?.error) { await window.klausDialog.alert(String(res.error)); return }
          await deps.refreshProjectWorkspaces({ render: true, refreshWorkdir: false })
          const savedId = typeof res?.id === 'string' ? res.id : null
          close()
          if (savedId) {
            if (onSavedProject) {
              await onSavedProject(deps.workspaceContainerKey(savedId))
            } else if (deps.canEditProjectForCurrentConversation()) {
              await deps.setWorkspaceForCurrentNewConversation(savedId)
            }
          }
        } catch (err) {
          await window.klausDialog.alert((err as Error | null)?.message || String(err))
        }
      })

      modal.querySelector('#project-modal-delete')?.addEventListener('click', async () => {
        if (!existing) return
        close()
        if (existing.kind === 'workspace') {
          await deps.removeWorkspaceProject({ id: existing.id, name: existing.name, roots: existing.roots })
        } else {
          await deps.removeProject({ key: existing.path, workdir: existing.path, name: existing.name })
        }
      })
    }

    document.body.appendChild(modal)
    modal.addEventListener('mousedown', (e) => { if (e.target === modal) close() })
    document.addEventListener('keydown', onKey, true)
    render()
  }

  async function openWorkspaceEditor(existing: { id: string; name: string; roots: string[] } | null) {
    await openProjectEditorModal(existing ? { kind: 'workspace', ...existing } : null)
  }

  function afterProjectMcpChange() {
    window.showToast?.(tt('mcp_project_needs_new_session'))
    if (document.getElementById('mcp-view')?.classList.contains('active') && typeof window.reloadMcpView === 'function') window.reloadMcpView()
  }

  function openProjectMcpModal(
    cwd: string,
    existing: { name?: string; config?: Record<string, unknown> & { type?: string; command?: string; args?: string[]; url?: string; env?: Record<string, string>; timeout?: number; alwaysLoad?: boolean }; scope?: string } | null,
    scope: string | null,
  ) {
    const klausApi = deps.getKlausApi()
    const isEdit = !!existing
    const cfg: Record<string, unknown> & { type?: string; command?: string; args?: string[]; url?: string; env?: Record<string, string>; timeout?: number; alwaysLoad?: boolean } = existing?.config || {}
    const type = cfg.type || 'stdio'
    let curScope = scope === 'local' ? 'local' : 'project'
    const cmdStr = type === 'stdio' ? formatMcpCommandLine(cfg.command || '', cfg.args || []) : ''
    const url = cfg.url || ''
    const envEntries = Object.entries(cfg.env || {})
    const timeout = cfg.timeout || ''

    const modal = document.createElement('div')
    modal.className = 'kls-modal-overlay'
    modal.innerHTML = `
    <div class="kls-modal ${mcpStyles['mcp-form-modal']}" role="dialog" aria-modal="true" aria-labelledby="pmcp-title">
      <div class="kls-modal-head">
        <div>
          <h3 class="kls-modal-title" id="pmcp-title">${isEdit ? escapeHtml(tt('mcp_edit_title')) : escapeHtml(curScope === 'local' ? tt('mcp_local_add') : tt('mcp_project_add'))}</h3>
          <p class="kls-modal-subtitle" id="pmcp-subtitle">${escapeHtml(curScope === 'local' ? tt('mcp_local_modal_subtitle') : tt('mcp_project_modal_subtitle'))}</p>
        </div>
        <button type="button" class="kls-modal-close" data-close aria-label="${escapeHtml(tt('cancel'))}">
          ${klausIcon('close', { size: 18 })}
        </button>
      </div>
      <div class="kls-modal-body">
        <div class="kls-field">
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_scope'))}</label>
          <div id="pmcp-scope" class="kls-select kls-select-block"></div>
        </div>
        <div class="kls-field">
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_type'))}</label>
          <div id="pmcp-type" class="kls-select kls-select-block"></div>
        </div>
        <div class="kls-field">
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_name'))} <span class="kls-required">*</span></label>
          <input class="kls-input" id="pmcp-name" placeholder="${escapeHtml(tt('mcp_field_name_placeholder'))}" value="${escapeHtml(existing?.name || '')}" ${isEdit ? 'readonly' : ''}>
        </div>
        <div class="kls-field" id="pmcp-cmd-wrap" ${type !== 'stdio' ? 'hidden' : ''}>
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_command'))} <span class="kls-required">*</span></label>
          <textarea class="kls-input kls-input-area" id="pmcp-cmd" rows="2" placeholder="npx -y @modelcontextprotocol/server-filesystem">${escapeHtml(cmdStr)}</textarea>
          <div class="kls-field-hint">${escapeHtml(tt('mcp_field_command_hint'))}</div>
        </div>
        <div class="kls-field" id="pmcp-url-wrap" ${type === 'stdio' ? 'hidden' : ''}>
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_url'))} <span class="kls-required">*</span></label>
          <input class="kls-input" id="pmcp-url" placeholder="https://..." value="${escapeHtml(url)}">
        </div>
        <div class="kls-field">
          <label class="kls-field-label kls-field-label-row">
            <span>${escapeHtml(tt('mcp_field_env'))} <span class="kls-field-optional">${escapeHtml(tt('mcp_field_env_optional'))}</span></span>
            <button type="button" class="kls-field-inline-btn" id="pmcp-env-paste">${escapeHtml(tt('mcp_field_env_paste'))}</button>
          </label>
          <div id="pmcp-env-rows"></div>
          <button type="button" class="kls-field-add-btn" id="pmcp-env-add">${escapeHtml(tt('mcp_field_env_add'))}</button>
        </div>
        <div class="kls-field">
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_timeout'))} <span class="kls-field-optional">${escapeHtml(tt('mcp_field_timeout_optional'))}</span></label>
          <input class="kls-input" id="pmcp-timeout" type="number" placeholder="60" value="${escapeHtml(String(timeout))}">
        </div>
        <div class="kls-field">
          <label class="kls-field-label">${escapeHtml(tt('mcp_field_always_load'))} <span class="kls-field-optional">${escapeHtml(tt('mcp_field_always_load_optional'))}</span></label>
          <label class="kls-checkbox"><input type="checkbox" id="pmcp-always-load" ${cfg.alwaysLoad === true ? 'checked' : ''}> ${escapeHtml(tt('mcp_field_always_load_hint'))}</label>
        </div>
      </div>
      <div class="${mcpStyles['mcp-form-error']}" id="pmcp-error" role="alert" hidden></div>
      <div class="kls-modal-foot">
        <button type="button" class="kls-submit-btn" id="pmcp-submit">${isEdit ? escapeHtml(tt('mcp_save_submit')) : escapeHtml(tt('mcp_add_submit'))}</button>
      </div>
    </div>
  `
    document.body.appendChild(modal)
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    let busy = false

    const titleEl = modal.querySelector('#pmcp-title')
    const subtitleEl = modal.querySelector('#pmcp-subtitle')
    const scopeSel = window.klsSelect!.bind(modal.querySelector('#pmcp-scope'), {
      items: [
        { value: 'project', label: tt('mcp_scope_project_option') },
        { value: 'local', label: tt('mcp_scope_local_option') },
      ],
      value: curScope,
      disabled: isEdit,
      onChange: (v: string) => {
        curScope = v === 'local' ? 'local' : 'project'
        if (!isEdit && titleEl) titleEl.textContent = curScope === 'local' ? tt('mcp_local_add') : tt('mcp_project_add')
        if (subtitleEl) subtitleEl.textContent = curScope === 'local' ? tt('mcp_local_modal_subtitle') : tt('mcp_project_modal_subtitle')
      },
    })

    const cmdWrap = modal.querySelector<HTMLElement>('#pmcp-cmd-wrap')
    const urlWrap = modal.querySelector<HTMLElement>('#pmcp-url-wrap')
    const typeSel = window.klsSelect!.bind(modal.querySelector('#pmcp-type'), {
      items: [
        { value: 'stdio', label: 'STDIO' },
        { value: 'sse', label: 'SSE' },
        { value: 'http', label: 'HTTP' },
      ],
      value: type,
      disabled: isEdit,
      onChange: (v: string) => { cmdWrap!.hidden = v !== 'stdio'; urlWrap!.hidden = v === 'stdio' },
    })

    const envRows = modal.querySelector('#pmcp-env-rows')
    const appendEnvRow = (k: string, v: string) => {
      const row = document.createElement('div')
      row.className = 'mcp-env-row'
      row.innerHTML = `
      <input class="kls-input" placeholder="KEY" value="${escapeHtml(k || '')}" data-ek>
      <input class="kls-input" placeholder="value" value="${escapeHtml(v || '')}" data-ev>
      <button type="button" class="mcp-env-del" aria-label="${escapeHtml(tt('remove'))}">
        ${klausIcon('close', { size: 14 })}
      </button>`
      row.querySelector('.mcp-env-del')!.addEventListener('click', () => row.remove())
      envRows!.appendChild(row)
    }
    if (envEntries.length) envEntries.forEach(([k, v]) => appendEnvRow(k, String(v)))
    modal.querySelector('#pmcp-env-add')!.addEventListener('click', () => appendEnvRow('', ''))
    modal.querySelector('#pmcp-env-paste')!.addEventListener('click', async () => {
      try {
        const text = await readClipboardText()
        text.trim().split('\n').forEach((line: string) => {
          const eq = line.indexOf('=')
          if (eq > 0) appendEnvRow(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
        })
      } catch {
        window.showToast?.(tt('clipboard_read_failed'))
      }
    })

    const submitBtn = modal.querySelector<HTMLButtonElement>('#pmcp-submit')!
    const closeBtn = modal.querySelector<HTMLButtonElement>('[data-close]')!
    const errorEl = modal.querySelector<HTMLElement>('#pmcp-error')!
    const showFormError = (message: string, target?: HTMLElement | null) => {
      errorEl.textContent = message
      errorEl.hidden = false
      modal.querySelector('.kls-modal')?.setAttribute('aria-describedby', 'pmcp-error')
      window.showToast?.(message)
      target?.focus()
    }
    const setBusy = (next: boolean) => {
      busy = next
      submitBtn.disabled = next
      closeBtn.disabled = next
      for (const select of [scopeSel, typeSel]) {
        const disabled = next || isEdit
        select.close()
        select.el.classList.toggle('is-disabled', disabled)
        const trigger = select.el.querySelector<HTMLButtonElement>('.kls-select-trigger')
        if (trigger) {
          trigger.disabled = disabled
          trigger.setAttribute('aria-disabled', disabled ? 'true' : 'false')
        }
      }
      modal.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.kls-modal-body input, .kls-modal-body textarea')
        .forEach(control => { control.disabled = next })
      modal.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>('.mcp-env-del, #pmcp-env-add, #pmcp-env-paste').forEach(control => { control.disabled = next })
    }
    const onModalKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!busy) closeModal()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = [...modal.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(element => !element.hidden && element.getClientRects().length > 0)
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    function closeModal() {
      if (!modal.isConnected) return
      document.removeEventListener('keydown', onModalKeyDown, true)
      scopeSel.destroy()
      typeSel.destroy()
      modal.remove()
      previousFocus?.focus()
    }
    modal.querySelector('[data-close]')!.addEventListener('click', closeModal)
    modal.addEventListener('click', (e) => { if (e.target === modal && !busy) closeModal() })
    document.addEventListener('keydown', onModalKeyDown, true)
    modal.querySelector<HTMLInputElement>('#pmcp-name')?.focus()

    submitBtn.addEventListener('click', async () => {
      if (busy) return
      errorEl.hidden = true
      modal.querySelector('.kls-modal')?.removeAttribute('aria-describedby')
      const name = modal.querySelector<HTMLInputElement>('#pmcp-name')!.value.trim()
      if (!name) { showFormError(tt('settings_mcp_name_required'), modal.querySelector<HTMLElement>('#pmcp-name')); return }
      const t = typeSel.getValue()
      const env: Array<{ key: string; value: string }> = []
      modal.querySelectorAll('#pmcp-env-rows .mcp-env-row').forEach((r) => {
        const k = r.querySelector<HTMLInputElement>('[data-ek]')?.value.trim() || ''
        const v = r.querySelector<HTMLInputElement>('[data-ev]')?.value || ''
        env.push({ key: k, value: v })
      })
      const built = buildMcpServerConfig(cfg, {
        type: t,
        commandLine: modal.querySelector<HTMLInputElement>('#pmcp-cmd')!.value,
        url: modal.querySelector<HTMLInputElement>('#pmcp-url')!.value,
        env,
        timeout: modal.querySelector<HTMLInputElement>('#pmcp-timeout')!.value,
        alwaysLoad: !!modal.querySelector<HTMLInputElement>('#pmcp-always-load')?.checked,
      })
      if (!built.ok) {
        const target = modal.querySelector<HTMLElement>(built.field === 'command' ? '#pmcp-cmd' : '#pmcp-url')
        showFormError(tt(built.field === 'command' ? 'mcp_field_command_required' : 'mcp_field_url_required'), target)
        return
      }
      const newCfg = built.config

      setBusy(true)
      try {
        const api = scopeSel.getValue() === 'local' ? klausApi.mcp?.local : klausApi.mcp?.project
        const res = isEdit
          ? await api?.update?.(cwd, name, newCfg)
          : await api?.create?.(cwd, name, newCfg)
        if (res?.ok !== true) throw new Error(res?.error || tt('settings_failed'))
        closeModal()
        afterProjectMcpChange()
      } catch (error) {
        showFormError((error as Error | null)?.message || String(error || tt('settings_failed')))
      } finally {
        setBusy(false)
      }
    })
  }

  function renderProjectPicker() {
    if (!projectPickerEl) return
    if (projectPickerReadOnly) {
      projectPickerEl.innerHTML = `
      <div class="project-picker-empty">${escapeHtml(tt('workdir_new_chat_only'))}</div>`
      return
    }
    const current = deps.currentEditableProjectWorkdir()
    const currentWorkspaceId = deps.currentEditableWorkspaceId()
    const items = projectPickerItems()
    const listHtml = items.length
      ? items.map(project => {
        const workdir = deps.normalizeProjectWorkdir(project.workdir)
        const selected = !currentWorkspaceId && !!workdir && workdir === current
        return `
        <button type="button" class="project-picker-item${selected ? ' is-selected' : ''}" data-project-workdir="${escapeHtml(workdir || '')}">
          <span class="project-picker-icon">${deps.isSshProjectWorkdir(workdir) ? deps.icons.ssh() : deps.icons.folder()}</span>
          <span class="project-picker-label">${escapeHtml(project.name || workdir || '')}</span>
          ${selected ? `<span class="project-picker-check">${deps.icons.pickerCheck()}</span>` : ''}
        </button>`
      }).join('')
      : `<div class="project-picker-empty">${escapeHtml(tt('project_picker_empty'))}</div>`
    const wsQuery = projectPickerSearch.trim().toLowerCase()
    const activeHostId = deps.currentComposerHostId()
    const availableWorkspaces = activeHostId ? deps.remoteHostWorkspaces(activeHostId) : deps.getProjectWorkspaces()
    const wsItems = availableWorkspaces.filter((ws) => !wsQuery
      || ws.name.toLowerCase().includes(wsQuery)
      || ws.roots.some((root) => root.toLowerCase().includes(wsQuery)))
    const workspaceListHtml = wsItems.length
      ? `<div class="project-picker-section-label">${escapeHtml(tt('workspace_section_label'))}</div>` + wsItems.map(ws => {
        const selected = ws.id === currentWorkspaceId
        return `
        <button type="button" class="project-picker-item${selected ? ' is-selected' : ''}" data-workspace-id="${escapeHtml(ws.id)}">
          <span class="project-picker-icon">${deps.icons.workspace()}</span>
          <span class="project-picker-label">${escapeHtml(ws.name || ws.roots[0] || '')}</span>
          ${selected ? `<span class="project-picker-check">${deps.icons.pickerCheck()}</span>` : ''}
        </button>`
      }).join('') + `<div class="project-picker-separator"></div>`
      : ''
    const noProjectSelected = !current && !currentWorkspaceId
    projectPickerEl.innerHTML = `
    <label class="project-picker-search">
      <span class="project-picker-search-icon">${deps.icons.search()}</span>
      <input type="search" value="${escapeHtml(projectPickerSearch)}" placeholder="${escapeHtml(tt('project_search_placeholder'))}" autocomplete="off">
    </label>
    ${workspaceListHtml}
    <div class="project-picker-list">${listHtml}</div>
    <div class="project-picker-separator"></div>
    <button type="button" class="project-picker-item project-picker-action" data-project-action="add">
      <span class="project-picker-icon">${deps.icons.add()}</span>
      <span class="project-picker-label">${escapeHtml(tt('project_add_new'))}</span>
    </button>
    ${!activeHostId ? `<button type="button" class="project-picker-item project-picker-action" data-project-action="workspace">
      <span class="project-picker-icon">${deps.icons.workspace()}</span>
      <span class="project-picker-label">${escapeHtml(tt('workspace_set'))}</span>
    </button>` : ''}
    <button type="button" class="project-picker-item project-picker-action" data-project-action="remote-device">
      <span class="project-picker-icon">${klausIcon('run-mode-local')}</span>
      <span class="project-picker-label">${escapeHtml(tt('project_connect_remote_device'))}</span>
    </button>
    <button type="button" class="project-picker-item project-picker-action" data-project-action="ssh">
      <span class="project-picker-icon">${deps.icons.ssh()}</span>
      <span class="project-picker-label">${escapeHtml(tt('project_connect_ssh'))}</span>
    </button>
    <button type="button" class="project-picker-item project-picker-action${noProjectSelected ? ' is-selected' : ''}" data-project-action="none">
      <span class="project-picker-icon">${deps.icons.noProject()}</span>
      <span class="project-picker-label">${escapeHtml(tt('project_no_project'))}</span>
      ${noProjectSelected ? `<span class="project-picker-check">${deps.icons.pickerCheck()}</span>` : ''}
    </button>`

    const input = projectPickerEl.querySelector('input')
    input?.addEventListener('input', () => {
      const caret = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length
      projectPickerSearch = input.value || ''
      renderProjectPicker()
      focusProjectPickerSearch(caret)
    })
    input?.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeProjectPicker()
      }
    })
    projectPickerEl.querySelectorAll('[data-project-workdir]').forEach((item) => {
      item.addEventListener('click', async () => {
        const workdir = item.getAttribute('data-project-workdir') || ''
        try {
          await deps.setProjectForCurrentNewConversation(workdir)
          closeProjectPicker()
        } catch (err) {
          console.warn('[projects] select failed:', err)
          await window.klausDialog.alert((err as Error | null)?.message || String(err))
        }
      })
    })
    projectPickerEl.querySelectorAll('[data-workspace-id]').forEach((item) => {
      item.addEventListener('click', async () => {
        const id = item.getAttribute('data-workspace-id') || ''
        try {
          await deps.setWorkspaceForCurrentNewConversation(id)
          closeProjectPicker()
        } catch (err) {
          console.warn('[workspaces] select failed:', err)
          await window.klausDialog.alert((err as Error | null)?.message || String(err))
        }
      })
    })
    projectPickerEl.querySelector('[data-project-action="add"]')?.addEventListener('click', async () => {
      try {
        await deps.addProjectFromProjectPicker()
        closeProjectPicker()
      } catch (err) {
        console.warn('[projects] add from picker failed:', err)
        await window.klausDialog.alert((err as Error | null)?.message || String(err))
      }
    })
    projectPickerEl.querySelector('[data-project-action="workspace"]')?.addEventListener('click', async () => {
      closeProjectPicker()
      try {
        await openWorkspaceEditor(null)
      } catch (err) {
        console.warn('[workspaces] editor failed:', err)
        await window.klausDialog.alert((err as Error | null)?.message || String(err))
      }
    })
    projectPickerEl.querySelector('[data-project-action="remote-device"]')?.addEventListener('click', async () => {
      closeProjectPicker()
      try {
        await deps.connectRemoteDeviceFromProjectPicker()
      } catch (err) {
        console.warn('[projects] remote computer connect failed:', err)
        await window.klausDialog.alert((err as Error | null)?.message || String(err))
      }
    })
    projectPickerEl.querySelector('[data-project-action="ssh"]')?.addEventListener('click', async () => {
      closeProjectPicker()
      try {
        await deps.connectSshFromProjectPicker()
      } catch (err) {
        console.warn('[projects] ssh connect failed:', err)
        await window.klausDialog.alert((err as Error | null)?.message || String(err))
      }
    })
    projectPickerEl.querySelector('[data-project-action="none"]')?.addEventListener('click', async () => {
      try {
        await deps.setProjectForCurrentNewConversation(null)
        closeProjectPicker()
      } catch (err) {
        console.warn('[projects] clear project failed:', err)
        await window.klausDialog.alert((err as Error | null)?.message || String(err))
      }
    })
  }

  async function openProjectPicker() {
    const btnWorkdir = deps.getBtnWorkdir()
    if (!btnWorkdir) return
    if (projectPickerEl) {
      closeProjectPicker()
      return
    }
    const readOnly = !deps.canEditProjectForCurrentConversation()
    if (readOnly) {
      window.showToast?.(tt('workdir_new_chat_only'))
      return
    }
    deps.hideSlashMenu()
    deps.hideComposerPlusMenu()
    deps.closeMainModelMenu()
    if (!readOnly) await deps.refreshProjectWorkspaces({ render: false, refreshWorkdir: false })
    projectPickerSearch = ''
    projectPickerReadOnly = readOnly
    projectPickerEl = document.createElement('div')
    projectPickerEl.className = `project-picker-popover${readOnly ? ' is-readonly' : ''}`
    projectPickerEl.setAttribute('role', 'dialog')
    projectPickerEl.setAttribute('aria-label', tt('project_picker_label'))
    document.body.appendChild(projectPickerEl)
    btnWorkdir.classList.add('open')
    btnWorkdir.setAttribute('aria-expanded', 'true')
    renderProjectPicker()
    positionProjectPicker()
    if (!readOnly) focusProjectPickerSearch()

    const onPointerDown = (event: PointerEvent) => {
      const currentBtn = deps.getBtnWorkdir()
      if (projectPickerEl?.contains(event.target as Node) || currentBtn?.contains(event.target as Node)) return
      closeProjectPicker()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeProjectPicker()
    }
    const onClose = () => closeProjectPicker()
    projectPickerCloseHandlers = { onPointerDown, onKeyDown, onClose }
    setTimeout(() => {
      if (!projectPickerEl) return
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('resize', onClose, true)
      document.addEventListener('scroll', onClose, true)
    }, 0)
  }

  function showProjectMenu(
    project: ProjectMenuEntry,
    anchor: HTMLElement,
    point: { x: number; y: number } | null = null,
  ) {
    const klausApi = deps.getKlausApi()
    deps.closeProjectMenu()
    if (!anchor && !point) return
    const menu = document.createElement('div')
    menu.className = 'project-menu'

    const addItem = (label: string, onClick: () => void | Promise<void>, options: { danger?: boolean; disabled?: boolean } = {}) => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'project-menu-item' + (options.danger ? ' danger' : '')
      if (options.disabled) item.disabled = true
      item.textContent = label
      item.addEventListener('click', async (e) => {
        e.stopPropagation()
        if (options.disabled) return
        deps.closeProjectMenu()
        await onClick()
      })
      menu.appendChild(item)
    }

    const targetKey = project.key || (project.hostId ? deps.deviceProjectKey(project.hostId, project.workdir) : project.workdir)
    const folderParsed = deps.parseFolderGroupKey(targetKey)
    const wsId = project.workspaceId || deps.workspaceIdFromKey(targetKey)
    const wsRecord = wsId && !project.hostId ? deps.workspaceById(wsId, null) : null
    const isLocalSavedProject = !project.hostId && !folderParsed
    const groupSessionIds = deps.projectGroupSessionIds(targetKey)
    const hasUnread = groupSessionIds.some(id => deps.isSidebarSessionCompleteUnread(id))

    addItem(tt('project_menu_new_chat'), async () => deps.startProjectNewChat(targetKey))

    if (isLocalSavedProject) {
      const placement = deps.currentProjectSectionPlacement(targetKey)
      const isPinned = placement === 'pinned'
      addItem(isPinned ? tt('project_menu_unpin') : tt('project_menu_pin'), () => {
        deps.moveProjectToSidebarSection(targetKey, isPinned ? 'projects' : 'pinned')
      })
      addItem(tt('project_menu_edit'), async () => {
        if (wsRecord) {
          await openProjectEditorModal({ kind: 'workspace', id: wsRecord.id, name: wsRecord.name, roots: wsRecord.roots })
        } else {
          await openProjectEditorModal({ kind: 'bare', path: project.workdir, name: project.name })
        }
      })
      const sectionSubmenuEntries: ProjectModalsSubmenuEntry[] = [
        {
          kind: 'item',
          label: tt('pinned_chats'),
          checked: placement === 'pinned',
          dataAttr: { 'data-move-project-section': 'pinned' },
          onClick: () => deps.moveProjectToSidebarSection(targetKey, 'pinned'),
        },
        ...deps.getSidebarCustomSections().map((sec): ProjectModalsSubmenuEntry => {
          const secKey = deps.customSectionKey(sec.id)
          return {
            kind: 'item',
            label: sec.name,
            checked: placement === secKey,
            dataAttr: { 'data-move-project-section': secKey },
            onClick: () => deps.moveProjectToSidebarSection(targetKey, secKey),
          }
        }),
        {
          kind: 'item',
          label: tt('projects'),
          checked: placement === 'projects',
          dataAttr: { 'data-move-project-section': 'projects' },
          onClick: () => deps.moveProjectToSidebarSection(targetKey, 'projects'),
        },
        { kind: 'divider' },
        {
          kind: 'item',
          label: tt('sidebar_new_section'),
          onClick: () => deps.openCustomSectionModal(null, (created) => {
            deps.moveProjectToSidebarSection(targetKey, deps.customSectionKey(created.id))
          }),
        },
      ]
      deps.attachSidebarSubmenu(menu, tt('project_menu_move_to_section'), sectionSubmenuEntries, deps.closeProjectMenu, {
        itemClassName: 'project-menu-item',
        dataSubmenu: 'project-move-section',
      })
    }

    if (project.workdir && !deps.isSshProjectWorkdir(project.workdir) && !project.hostId) {
      addItem(tt('project_menu_reveal'), async () => {
        await klausApi.artifacts?.reveal?.(project.workdir).catch((err: unknown) => console.warn('[projects] reveal failed:', err))
      })
    }
    if (project.workdir) {
      addItem(tt('project_menu_copy_path'), async () => {
        await writeClipboardText(project.workdir).catch((err: unknown) => console.warn('[projects] copy path failed:', err))
      })
    }

    addItem(tt('project_menu_mark_read'), () => deps.markSessionsReadInGroup(groupSessionIds), { disabled: !hasUnread })
    addItem(tt('project_menu_archive_threads'), () => deps.archiveSessionsInGroup(project.name, groupSessionIds), { disabled: groupSessionIds.length === 0 })

    if (project.hostId && !folderParsed) {
      const remoteHostId = project.hostId
      const host = deps.getCachedDeviceHosts().find(item => item.id === remoteHostId)
      const hostName = host?.name || remoteHostId
      addItem(tt('device_section_add_project').replace('{device}', hostName), async () => {
        await deps.connectRemoteDeviceFromProjectPicker(remoteHostId)
      })
      if (host && host.status !== 'online') {
        addItem(tt('device_reconnect_action'), async () => deps.reconnectSidebarRemoteDevice(remoteHostId))
      }
    }
    if (!folderParsed) {
      addItem(tt('project_menu_remove'), async () => {
        if (wsRecord) await deps.removeWorkspaceProject(wsRecord)
        else await deps.removeProject(project)
      }, { danger: true })
    }

    deps.attachSidebarMenuChrome(menu, anchor, point)
  }

  return {
    isProjectPickerOpen: () => !!projectPickerEl,
    renderProjectPicker,
    openProjectPicker,
    closeProjectPicker,
    openProjectEditorModal,
    openWorkspaceEditor,
    openProjectMcpModal,
    showProjectMenu,
  }
}
