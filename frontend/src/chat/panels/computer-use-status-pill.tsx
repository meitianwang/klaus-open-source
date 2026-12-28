import { t } from '../../i18n'
import { showToast } from '../../app/ui-shared'
import { ensureFloatingRoot, positionFloatingElement } from '../../app/floating-position'

export type ControlPillPhase = 'idle' | 'controlling' | 'guiding' | 'paused'

export interface ControlStatusSnapshot {
  mode: 'new-conversation' | 'control-companion'
  sessionId?: string
  status?: 'controlling' | 'guiding' | 'paused'
  guideCount: number
  appName?: string
  companionEnabled?: boolean
}

export interface ControlStatusBridge {
  getState(): Promise<ControlStatusSnapshot | undefined>
  subscribeControl(handler: (state: ControlStatusSnapshot) => void): () => void
  subscribeTccRecovered?(handler: (payload: { sessionId?: string }) => void): () => void
  openCompanion(): Promise<unknown>
  stopCompanion?(sessionId?: string): Promise<unknown>
  openSettings?(): void
}

export function resolveControlPillPhase(snapshot: ControlStatusSnapshot | null | undefined): ControlPillPhase {
  if (!snapshot || snapshot.mode !== 'control-companion') return 'idle'
  if (snapshot.status === 'paused') return 'paused'
  if (snapshot.status === 'guiding') return 'guiding'
  return 'controlling'
}

function defaultControlStatusBridge(): ControlStatusBridge | null {
  const klaus = (window as any).klaus
  const cu = klaus?.settings?.computerUse
  if (typeof cu?.controlState !== 'function') return null
  return {
    getState: () => Promise.resolve(cu.controlState()).catch(() => undefined),
    subscribeControl: handler => typeof klaus?.on?.computerUseControlStateChanged === 'function'
      ? klaus.on.computerUseControlStateChanged((raw: unknown) => {
          if (raw && typeof raw === 'object') handler(raw as ControlStatusSnapshot)
        })
      : () => {},
    subscribeTccRecovered: typeof klaus?.on?.computerUseTccRecovered === 'function'
      ? handler => klaus.on.computerUseTccRecovered((raw: unknown) => {
          handler((raw && typeof raw === 'object' ? raw : {}) as { sessionId?: string })
        })
      : undefined,
    openCompanion: () => typeof cu.openCompanion === 'function' ? Promise.resolve(cu.openCompanion()) : Promise.resolve(),
    stopCompanion: sessionId => typeof cu.stopTurn === 'function' ? Promise.resolve(cu.stopTurn(sessionId)) : Promise.resolve(),
    openSettings: () => {
      const opener = (window as any).openSettings
      if (typeof opener === 'function') opener('screenCompanion')
    },
  }
}

function describePhase(phase: ControlPillPhase, appName?: string): string {
  const base = phase === 'idle'
    ? t('screen_companion_sidebar_launch')
    : phase === 'paused'
      ? t('computer_use_pill_paused')
      : phase === 'guiding'
        ? t('computer_use_pill_guiding')
        : t('computer_use_pill_controlling')
  return phase !== 'idle' && appName ? `${base} · ${appName}` : base
}

/**
 * Controller for the leftmost 48px `#primary-rail` Screen Companion icon launcher.
 * Reflects the four live companion states (`idle`, `controlling`, `guiding`, `paused`),
 * hides when `companionEnabled === false` in idle state, opens the floating bar on click,
 * offers a right-click context menu straight to Screen Companion settings (and stop when active),
 * and surfaces post-TCC-restart recovery toasts.
 */
export function mountComputerUseStatusPill(bridge?: ControlStatusBridge): () => void {
  const resolved = bridge ?? defaultControlStatusBridge()
  const button = document.getElementById('btn-rail-screen-companion') as HTMLButtonElement | null
  if (!resolved || !button) return () => {}

  let active = true
  let latest: ControlStatusSnapshot | null = null
  let menuEl: HTMLDivElement | null = null

  const closeMenu = () => {
    if (!menuEl) return
    menuEl.remove()
    menuEl = null
    document.removeEventListener('mousedown', onOutsidePointer, true)
    document.removeEventListener('keydown', onEscape, true)
    window.removeEventListener('blur', closeMenu)
  }

  const onOutsidePointer = (event: MouseEvent) => {
    if (menuEl && event.target instanceof Node && !menuEl.contains(event.target)) {
      closeMenu()
    }
  }

  const onEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMenu()
    }
  }

  const applySnapshot = (snapshot: ControlStatusSnapshot | null) => {
    const prevPhase = resolveControlPillPhase(latest)
    latest = snapshot
    const phase = resolveControlPillPhase(snapshot)
    const shouldHide = phase === 'idle' && snapshot !== null && snapshot.companionEnabled === false
    button.hidden = shouldHide
    button.dataset.cuStatusPill = phase
    const label = describePhase(phase, snapshot?.appName)
    button.setAttribute('aria-label', label)
    delete button.dataset.klausTip
    button.removeAttribute('title')
    if (
      typeof window !== 'undefined'
      && typeof window.dispatchEvent === 'function'
      && phase !== 'idle'
      && (phase !== prevPhase || Boolean(snapshot?.appName))
    ) {
      const EventCtor = (window as unknown as { CustomEvent?: typeof CustomEvent }).CustomEvent ?? (typeof CustomEvent === 'function' ? CustomEvent : null)
      if (EventCtor) {
        window.dispatchEvent(new EventCtor('klaus:companion-practice-event', {
          detail: {
            phase,
            status: snapshot?.status,
            mode: snapshot?.mode,
            appName: snapshot?.appName,
          },
        }))
      }
    }
  }

  const openContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    closeMenu()
    const phase = resolveControlPillPhase(latest)
    const menu = document.createElement('div')
    menu.className = 'primary-rail-context-menu'
    menu.setAttribute('role', 'menu')
    menu.dataset.cuRailMenu = 'open'

    const addItem = (label: string, onSelect: () => void, danger = false) => {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = danger ? 'primary-rail-context-menu-item is-danger' : 'primary-rail-context-menu-item'
      item.setAttribute('role', 'menuitem')
      item.textContent = label
      item.addEventListener('click', () => {
        closeMenu()
        onSelect()
      })
      menu.appendChild(item)
    }

    addItem(t('screen_companion_menu_open'), () => { void resolved.openCompanion() })
    if (phase !== 'idle' && resolved.stopCompanion) {
      addItem(t('screen_companion_menu_stop'), () => { void resolved.stopCompanion?.(latest?.sessionId) }, true)
    }
    if (resolved.openSettings) {
      addItem(t('screen_companion_menu_settings'), () => { resolved.openSettings?.() })
    }

    ;(ensureFloatingRoot(document) ?? document.body).appendChild(menu)
    positionFloatingElement(button, menu, {
      placement: 'right',
      align: 'end',
      offset: 8,
      margin: 8,
    })
    menuEl = menu
    document.addEventListener('mousedown', onOutsidePointer, true)
    document.addEventListener('keydown', onEscape, true)
    window.addEventListener('blur', closeMenu)
  }

  const onClick = () => {
    closeMenu()
    void resolved.openCompanion()
  }

  button.addEventListener('click', onClick)
  button.addEventListener('contextmenu', openContextMenu)

  void resolved.getState().then(next => {
    if (active && next) applySnapshot(next)
  })
  const offControl = resolved.subscribeControl(next => {
    if (active) applySnapshot(next)
  })
  const offTcc = resolved.subscribeTccRecovered?.(() => {
    showToast(t('computer_use_tcc_recovered_toast'))
  })

  return () => {
    active = false
    closeMenu()
    button.removeEventListener('click', onClick)
    button.removeEventListener('contextmenu', openContextMenu)
    offControl()
    offTcc?.()
  }
}
