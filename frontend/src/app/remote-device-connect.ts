// "Connect Remote Device" modal — parallel to ssh-connect.ts (`openSshConnectModal`).
//
// Lets the user pick another signed-in Klaus computer on the same account, then:
//   1. Pick an existing registered project or workspace on that computer
//   2. One-click `git clone` the current local Git repository onto that computer
//   3. Browse remote directories (and optionally create a new folder)
//   4. Or run directly on that computer without binding a project folder
//
// Existing SSH connection flow (`ssh-connect.ts`) remains 100% separate and untouched.
import { icon } from '../icons/registry'
import { cachedDevices, cachedHostProjects, desktopDevices, type DesktopDevice } from '../../bridge/ipc'
import { formatDeviceSubtitle, sortDevicesDeterministically, supportsRemoteExecution } from '../chat/device-location'

export interface RemoteDeviceConnectResult {
  hostId: string
  hostName: string
  workdir: string | null
  workspaceId: string | null
  label: string
}

const ESC_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, ch => ESC_MAP[ch])
const tt = (key: string): string => ((window as any).tt ? (window as any).tt(key) : key)

function basename(targetPath: string): string {
  return String(targetPath || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || targetPath
}

function repoNameFromUrl(url: string): string {
  const cleaned = url.trim().replace(/[\\/]+$/, '').replace(/\.git$/i, '')
  const tail = cleaned.split(/[/:]/).pop() || ''
  return tail.replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
}

;(window as any).openRemoteDeviceConnectModal = function openRemoteDeviceConnectModal(
  options: { initialHostId?: string | null; localWorkdir?: string | null } = {},
): Promise<RemoteDeviceConnectResult | null> {
  const remoteApi = (window as any).klaus?.remoteDesktop
  if (!remoteApi) return Promise.resolve(null)

  return new Promise(resolve => {
    let settled = false
    let selectedHostId: string | null = options.initialHostId || null
    let activeTab: 'projects' | 'browse' | 'clone' = 'projects'
    let browsePath = '~'
    let browseParent: string | null = null
    let browseEntries: Array<{ name: string; path: string }> = []
    let browseTruncated = false
    let browseLoading = false
    let browseSeq = 0
    let contextLoading = false
    let errorMessage = ''
    let cloneBusy = false
    let localRepoUrl: string | null = null
    let localRelativePath = ''
    const initiallyConnectedHostIds = new Set(
      cachedDevices().hosts.filter(h => h.connected === true).map(h => h.id),
    )
    const temporarilyProbedHosts = new Set<string>()

    const overlay = document.createElement('div')
    overlay.className = 'kls-modal-overlay'
    overlay.innerHTML = `
      <div class="kls-modal ssh-modal remote-device-modal">
        <div class="ssh-head">
          <span class="ssh-head-badge" aria-hidden="true">${icon('run-mode-local', { size: 18 })}</span>
          <div class="ssh-head-text">
            <h3 class="ssh-head-title">${esc(tt('remote_device_modal_title'))}</h3>
            <p class="ssh-head-subtitle" id="rd-subtitle">${esc(tt('remote_device_modal_subtitle'))}</p>
          </div>
          <button class="kls-modal-close" data-close aria-label="close">
            ${icon('close', { size: 18 })}
          </button>
        </div>
        <div class="ssh-body" id="rd-body"></div>
      </div>`
    document.body.appendChild(overlay)

    const body = overlay.querySelector<HTMLElement>('#rd-body')!
    const subtitle = overlay.querySelector<HTMLElement>('#rd-subtitle')!

    const close = (result: RemoteDeviceConnectResult | null) => {
      if (settled) return
      settled = true
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('klaus:device-status', onExternalUpdate)
      window.removeEventListener('klaus:devices-changed', onExternalUpdate)
      overlay.remove()
      if (result?.hostId) {
        void remoteApi.reconnect?.(result.hostId)?.catch?.(() => {})
      }
      for (const probedHostId of temporarilyProbedHosts) {
        if (probedHostId !== result?.hostId && !initiallyConnectedHostIds.has(probedHostId)) {
          void remoteApi.disconnect?.(probedHostId, { forget: false })?.catch?.(() => {})
        }
      }
      resolve(result)
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close(null)
    }
    const onExternalUpdate = () => render()

    document.addEventListener('keydown', onKey, true)
    window.addEventListener('klaus:device-status', onExternalUpdate)
    window.addEventListener('klaus:devices-changed', onExternalUpdate)
    overlay.querySelector('[data-close]')!.addEventListener('click', () => close(null))
    overlay.addEventListener('click', event => {
      if (event.target === overlay) close(null)
    })

    if (options.localWorkdir) {
      void remoteApi.projectContext(null, { workdir: options.localWorkdir })
        .then((ctx: any) => {
          const root = Array.isArray(ctx?.roots) ? ctx.roots[0] : null
          if (root?.repository) {
            const rawRepo = String(root.repository)
            localRepoUrl = /^(?:https?:\/\/|git@|ssh:\/\/)/i.test(rawRepo) ? rawRepo : `https://${rawRepo}.git`
            localRelativePath = typeof root.relativePath === 'string' ? root.relativePath : ''
            if (!settled) render()
          }
        })
        .catch(() => {})
    }

    function currentHost(): DesktopDevice | undefined {
      const hosts = sortDevicesDeterministically(cachedDevices().hosts)
      if (selectedHostId) {
        const match = hosts.find(h => h.id === selectedHostId)
        if (match) return match
      }
      const firstOnline = hosts.find(h => h.status === 'online' && supportsRemoteExecution(h))
        || hosts.find(h => supportsRemoteExecution(h))
        || hosts.find(h => h.status === 'online')
        || hosts[0]
      selectedHostId = firstOnline?.id ?? null
      return firstOnline
    }

    async function loadHostContext(hostId: string): Promise<void> {
      if (!initiallyConnectedHostIds.has(hostId)) temporarilyProbedHosts.add(hostId)
      contextLoading = true
      errorMessage = ''
      render()
      try {
        const ctx = await remoteApi.projectContext(hostId, {})
        if (settled || selectedHostId !== hostId) return
        if (ctx?.homeDir && browsePath === '~') browsePath = ctx.homeDir
      } catch (error) {
        if (!settled && selectedHostId === hostId) {
          errorMessage = (error as Error)?.message || tt('device_load_failed')
        }
      } finally {
        if (!settled && selectedHostId === hostId) {
          contextLoading = false
          render()
        }
      }
    }

    async function loadBrowse(hostId: string, targetPath: string): Promise<void> {
      if (!initiallyConnectedHostIds.has(hostId)) temporarilyProbedHosts.add(hostId)
      const seq = ++browseSeq
      browseLoading = true
      errorMessage = ''
      render()
      try {
        const result = await remoteApi.browse(hostId, targetPath)
        if (settled || seq !== browseSeq || selectedHostId !== hostId) return
        browsePath = result?.path || targetPath
        browseParent = result?.parent || null
        browseEntries = Array.isArray(result?.entries) ? result.entries : []
        browseTruncated = Boolean(result?.truncated)
      } catch (error) {
        if (!settled && seq === browseSeq && selectedHostId === hostId) {
          errorMessage = (error as Error)?.message || tt('device_directory_failed')
        }
      } finally {
        if (!settled && seq === browseSeq && selectedHostId === hostId) {
          browseLoading = false
          render()
        }
      }
    }

    function renderHostPickerView(): void {
      const snapshot = cachedDevices()
      const hosts = sortDevicesDeterministically(snapshot.hosts)
      subtitle.textContent = tt('remote_device_modal_subtitle')
      if (hosts.length === 0) {
        body.innerHTML = `
          <div class="ssh-empty" style="padding:18px 4px;color:var(--fg-secondary);font-size:var(--text-small);line-height:1.55;">
            <p style="margin:0 0 12px;">${esc(!snapshot.accountLinked ? tt('device_signin') : !snapshot.enabled ? tt('device_bridge_disabled_hint') : tt('device_empty'))}</p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="ssh-btn ssh-btn-primary" id="rd-open-settings">${esc(tt('device_open_remote_settings'))}</button>
              <button type="button" class="ssh-btn" id="rd-refresh-hosts">${esc(tt('device_refresh'))}</button>
            </div>
          </div>`
        body.querySelector('#rd-open-settings')?.addEventListener('click', () => {
          close(null)
          ;(window as any).openSettings?.('mobile')
        })
        body.querySelector('#rd-refresh-hosts')?.addEventListener('click', () => {
          void desktopDevices({ preferCache: false }).then(() => { if (!settled) render() })
        })
        return
      }

      const active = currentHost()
      const cached = active ? cachedHostProjects(active.id) : null
      const projects = Array.isArray(cached?.projects) ? cached!.projects : []
      const isOnline = active?.status === 'online'
      const isSupported = active ? supportsRemoteExecution(active) : false

      body.innerHTML = `
        <div class="rd-section" style="display:flex;flex-direction:column;gap:12px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <label style="font-size:var(--text-caption);color:var(--fg-tertiary);font-weight:500;">${esc(tt('remote_device_pick_computer'))}</label>
            <button type="button" class="ssh-btn" id="rd-refresh-hosts" style="padding:3px 8px;font-size:var(--text-caption);">${esc(tt('device_refresh'))}</button>
          </div>
          <div class="ssh-saved-list" style="max-height:148px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">
            ${hosts.map(host => {
              const selected = active?.id === host.id
              const online = host.status === 'online'
              return `<div style="display:flex;align-items:center;gap:6px;">
                <button type="button" class="project-picker-item${selected ? ' is-selected' : ''}" data-rd-host="${esc(host.id)}" style="flex:1;min-width:0;">
                  <span class="project-picker-icon">${icon('run-mode-local', { size: 15 })}</span>
                  <span class="project-picker-label" style="display:flex;flex-direction:column;gap:1px;">
                    <span>${esc(host.name)}</span>
                    <span style="font-size:var(--text-caption);color:var(--fg-tertiary);">${esc(formatDeviceSubtitle(host, tt))}</span>
                  </span>
                  <span class="project-picker-check">${selected ? icon('check', { size: 14 }) : ''}</span>
                </button>
                ${!online && supportsRemoteExecution(host) ? `<button type="button" class="ssh-btn" data-rd-reconnect="${esc(host.id)}" style="padding:4px 10px;font-size:var(--text-caption);">${esc(tt('device_reconnect_action'))}</button>` : ''}
              </div>`
            }).join('')}
          </div>

          ${active && !isSupported ? `
            <div style="padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-small);color:var(--fg-secondary);">
              ${esc(formatDeviceSubtitle(active, tt))}
            </div>
          ` : active ? `
            <div style="display:flex;gap:6px;border-bottom:1px solid var(--border);padding-bottom:8px;">
              <button type="button" class="ssh-btn${activeTab === 'projects' ? ' ssh-btn-primary' : ''}" data-rd-tab="projects" style="padding:4px 10px;font-size:var(--text-caption);">${esc(tt('remote_device_tab_projects'))}</button>
              <button type="button" class="ssh-btn${activeTab === 'browse' ? ' ssh-btn-primary' : ''}" data-rd-tab="browse" style="padding:4px 10px;font-size:var(--text-caption);">${esc(tt('remote_device_tab_browse'))}</button>
              ${localRepoUrl ? `<button type="button" class="ssh-btn${activeTab === 'clone' ? ' ssh-btn-primary' : ''}" data-rd-tab="clone" style="padding:4px 10px;font-size:var(--text-caption);">${esc(tt('remote_device_tab_clone'))}</button>` : ''}
            </div>

            ${errorMessage ? `<div class="ssh-error" role="alert" style="color:var(--danger,#dc2626);font-size:var(--text-caption);">${esc(errorMessage)}</div>` : ''}

            ${!isOnline ? `
              <div style="padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-small);color:var(--fg-secondary);display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <span>${esc(tt('device_banner_offline').replace('{device}', active.name))}</span>
                <button type="button" class="ssh-btn ssh-btn-primary" id="rd-use-offline">${esc(tt('remote_device_select_anyway'))}</button>
              </div>
            ` : activeTab === 'projects' ? `
              <div style="max-height:190px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">
                <button type="button" class="project-picker-item" id="rd-no-project">
                  <span class="project-picker-icon">${icon('chat-project-no-project', { size: 15 })}</span>
                  <span class="project-picker-label">${esc(tt('remote_device_run_without_project'))}</span>
                </button>
                ${projects.map((proj: any) => {
                  const p = typeof proj === 'string' ? proj : proj?.path
                  if (!p) return ''
                  return `<button type="button" class="project-picker-item" data-rd-project="${esc(p)}">
                    <span class="project-picker-icon">${icon('folder', { size: 15 })}</span>
                    <span class="project-picker-label" style="display:flex;flex-direction:column;gap:1px;">
                      <span>${esc(basename(p))}</span>
                      <span style="font-size:var(--text-caption);color:var(--fg-tertiary);">${esc(p)}</span>
                    </span>
                  </button>`
                }).join('')}
                ${!projects.length && !contextLoading ? `<div style="padding:8px;color:var(--fg-tertiary);font-size:var(--text-caption);">${esc(tt('remote_device_no_saved_projects'))}</div>` : ''}
                ${contextLoading ? `<div style="padding:8px;color:var(--fg-tertiary);font-size:var(--text-caption);">${esc(tt('device_checking'))}</div>` : ''}
              </div>
            ` : activeTab === 'browse' ? `
              <div style="display:flex;flex-direction:column;gap:8px;">
                <form id="rd-browse-form" style="display:flex;gap:6px;">
                  <button type="button" class="ssh-btn" id="rd-up-btn" ${browseParent ? '' : 'disabled'} aria-label="up">${icon('up', { size: 14 })}</button>
                  <button type="button" class="ssh-btn" id="rd-home-btn" aria-label="home">${icon('home', { size: 14 })}</button>
                  <input id="rd-path-input" class="ssh-input" value="${esc(browsePath)}" style="flex:1;min-width:0;" />
                  <button type="submit" class="ssh-btn">${esc(tt('device_open'))}</button>
                </form>
                <div style="max-height:168px;overflow-y:auto;display:flex;flex-direction:column;gap:2px;border:1px solid var(--border);border-radius:var(--radius-xs);padding:4px;">
                  ${browseLoading ? `<div style="padding:10px;color:var(--fg-tertiary);font-size:var(--text-caption);">${esc(tt('device_checking'))}</div>` : browseEntries.map(entry => `
                    <button type="button" class="project-picker-item" data-rd-dir="${esc(entry.path)}">
                      <span class="project-picker-icon">${icon('folder', { size: 15 })}</span>
                      <span class="project-picker-label">${esc(entry.name)}</span>
                    </button>
                  `).join('') || `<div style="padding:10px;color:var(--fg-tertiary);font-size:var(--text-caption);">${esc(tt('ssh_empty_dir'))}</div>`}
                  ${browseTruncated ? `<div style="padding:6px 8px;color:var(--fg-tertiary);font-size:var(--text-caption);">${esc(tt('device_directory_truncated'))}</div>` : ''}
                </div>
                <div style="display:flex;justify-content:space-between;gap:8px;">
                  <button type="button" class="ssh-btn" id="rd-mkdir-btn">${esc(tt('device_create_directory'))}</button>
                  <button type="button" class="ssh-btn ssh-btn-primary" id="rd-bind-dir-btn" ${browseLoading ? 'disabled' : ''}>${esc(tt('device_use_directory'))}</button>
                </div>
              </div>
            ` : `
              <form id="rd-clone-form" style="display:flex;flex-direction:column;gap:8px;">
                <div style="font-size:var(--text-caption);color:var(--fg-secondary);">${esc(tt('remote_device_clone_desc'))}</div>
                <input id="rd-clone-url" class="ssh-input" value="${esc(localRepoUrl || '')}" placeholder="https://github.com/org/repo.git" required />
                <div style="display:flex;gap:6px;">
                  <input id="rd-clone-parent" class="ssh-input" value="${esc(cached?.homeDir ? `${cached.homeDir}/workspace` : '~/workspace')}" style="flex:1;" placeholder="~/workspace" />
                  <input id="rd-clone-folder" class="ssh-input" value="${esc(repoNameFromUrl(localRepoUrl || ''))}" style="width:140px;" />
                </div>
                <div style="display:flex;justify-content:flex-end;">
                  <button type="submit" class="ssh-btn ssh-btn-primary" ${cloneBusy ? 'disabled' : ''}>${esc(cloneBusy ? tt('remote_device_cloning') : tt('remote_device_clone_action'))}</button>
                </div>
              </form>
            `}
          ` : ''}
        </div>
      `

      body.querySelector('#rd-refresh-hosts')?.addEventListener('click', () => {
        void desktopDevices({ preferCache: false }).then(() => { if (!settled) render() })
      })
      body.querySelectorAll<HTMLButtonElement>('[data-rd-host]').forEach(btn => {
        btn.addEventListener('click', () => {
          const nextId = btn.dataset.rdHost || null
          if (!nextId || nextId === selectedHostId) return
          selectedHostId = nextId
          browsePath = cachedHostProjects(nextId)?.homeDir || '~'
          errorMessage = ''
          render()
          const host = cachedDevices().hosts.find(h => h.id === nextId)
          if (host?.status === 'online' && supportsRemoteExecution(host)) {
            void loadHostContext(nextId)
            if (activeTab === 'browse') void loadBrowse(nextId, browsePath)
          }
        })
      })
      body.querySelectorAll<HTMLButtonElement>('[data-rd-reconnect]').forEach(btn => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.rdReconnect
          if (!id) return
          void remoteApi.reconnect(id).then(() => desktopDevices({ preferCache: false })).finally(() => { if (!settled) render() })
        })
      })
      body.querySelectorAll<HTMLButtonElement>('[data-rd-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
          const tab = btn.dataset.rdTab as 'projects' | 'browse' | 'clone'
          if (!tab || tab === activeTab) return
          activeTab = tab
          errorMessage = ''
          render()
          if (tab === 'browse' && active && active.status === 'online' && supportsRemoteExecution(active)) {
            void loadBrowse(active.id, browsePath)
          }
        })
      })
      body.querySelector('#rd-use-offline')?.addEventListener('click', () => {
        if (!active) return
        close({ hostId: active.id, hostName: active.name, workdir: null, workspaceId: null, label: active.name })
      })
      body.querySelector('#rd-no-project')?.addEventListener('click', () => {
        if (!active) return
        close({ hostId: active.id, hostName: active.name, workdir: null, workspaceId: null, label: active.name })
      })
      body.querySelectorAll<HTMLButtonElement>('[data-rd-project]').forEach(btn => {
        btn.addEventListener('click', () => {
          if (!active) return
          const workdir = btn.dataset.rdProject || null
          close({ hostId: active.id, hostName: active.name, workdir, workspaceId: null, label: workdir ? basename(workdir) : active.name })
        })
      })
      body.querySelector('#rd-browse-form')?.addEventListener('submit', event => {
        event.preventDefault()
        if (!active) return
        const input = body.querySelector<HTMLInputElement>('#rd-path-input')
        if (input?.value) void loadBrowse(active.id, input.value.trim())
      })
      body.querySelector('#rd-up-btn')?.addEventListener('click', () => {
        if (active && browseParent) void loadBrowse(active.id, browseParent)
      })
      body.querySelector('#rd-home-btn')?.addEventListener('click', () => {
        if (active) void loadBrowse(active.id, cached?.homeDir || '~')
      })
      body.querySelectorAll<HTMLButtonElement>('[data-rd-dir]').forEach(btn => {
        btn.addEventListener('click', () => {
          if (active && btn.dataset.rdDir) void loadBrowse(active.id, btn.dataset.rdDir)
        })
      })
      body.querySelector('#rd-mkdir-btn')?.addEventListener('click', async () => {
        if (!active) return
        const folderName = await (window as any).klausDialog?.prompt?.({
          title: tt('device_create_directory'),
          placeholder: 'new-project',
        })
        if (!folderName || !String(folderName).trim()) return
        const sep = browsePath.includes('\\') ? '\\' : '/'
        const target = `${browsePath.replace(/[\\/]+$/, '')}${sep}${String(folderName).trim()}`
        try {
          await remoteApi.addProject(active.id, target, undefined, true)
          void loadBrowse(active.id, target)
        } catch (err) {
          errorMessage = (err as Error)?.message || tt('device_directory_failed')
          render()
        }
      })
      body.querySelector('#rd-bind-dir-btn')?.addEventListener('click', async () => {
        if (!active) return
        const chosen = body.querySelector<HTMLInputElement>('#rd-path-input')?.value?.trim() || browsePath
        try {
          const added = await remoteApi.addProject(active.id, chosen, basename(chosen), false)
          const resolvedPath = added?.path || chosen
          close({ hostId: active.id, hostName: active.name, workdir: resolvedPath, workspaceId: null, label: basename(resolvedPath) })
        } catch (err) {
          errorMessage = (err as Error)?.message || tt('device_directory_failed')
          render()
        }
      })
      body.querySelector('#rd-clone-form')?.addEventListener('submit', async event => {
        event.preventDefault()
        if (!active || cloneBusy) return
        const repoUrl = body.querySelector<HTMLInputElement>('#rd-clone-url')?.value?.trim() || ''
        const parentPath = body.querySelector<HTMLInputElement>('#rd-clone-parent')?.value?.trim() || undefined
        const folderName = body.querySelector<HTMLInputElement>('#rd-clone-folder')?.value?.trim() || undefined
        if (!repoUrl) return
        cloneBusy = true
        errorMessage = ''
        render()
        try {
          const result = await remoteApi.cloneProject(active.id, {
            repositoryUrl: repoUrl,
            parentPath,
            folderName,
            ...(localRelativePath ? { relativePath: localRelativePath } : {}),
          })
          const clonedWorkdir = result?.workdir || result?.path
          if (!result?.ok || !clonedWorkdir) {
            throw new Error(result?.issue?.message || tt('remote_device_clone_failed'))
          }
          close({
            hostId: active.id,
            hostName: active.name,
            workdir: clonedWorkdir,
            workspaceId: null,
            label: basename(clonedWorkdir),
          })
        } catch (err) {
          cloneBusy = false
          errorMessage = (err as Error)?.message || tt('remote_device_clone_failed')
          render()
        }
      })
    }

    function render(): void {
      if (settled) return
      renderHostPickerView()
    }

    render()
    void desktopDevices({ preferCache: true }).then(() => {
      if (settled) return
      const active = currentHost()
      render()
      if (active?.status === 'online' && supportsRemoteExecution(active)) void loadHostContext(active.id)
    })
  })
}
