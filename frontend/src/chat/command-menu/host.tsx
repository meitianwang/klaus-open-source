// Command menu host: mounts the global search panel behind the titlebar
// search button and ⌘K shortcut.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { getMainModelPaletteBridge } from '../composer/model-select'
import { openWorkspaceFilePath } from '../workspace-panel'
import { mountBrowserSecretFillDialogs } from '../panels/browser-secret-fill'
import { mountComputerUseQuotaGuard } from '../panels/computer-use-quota-guard'
import { mountComputerUseStatusPill } from '../panels/computer-use-status-pill'
import { CommandMenu, type CommandMenuDeps } from './command-menu'
import type { CommandMenuContentHit, CommandMenuLocation, CommandMenuMode } from './model'
import {
  currentThemeChoice,
  loadSavedCommandMenuLocations,
  openCommandMenuLocation,
  type ThemeChoice,
} from './providers'

interface HostState {
  open: boolean
  mode: CommandMenuMode
  intent: boolean
  query: string
  highlighted: number | null
}

function api(): any {
  return (window as any).klausCommandMenu
}

function Host() {
  const [state, setState] = useState<HostState>({ open: false, mode: 'root', intent: false, query: '', highlighted: 0 })
  const [locations, setLocations] = useState<CommandMenuLocation[]>([])

  const close = useCallback(() => setState(prev => ({ ...prev, open: false })), [])

  // Refresh saved local workspaces and projects each time the panel opens so
  // additions, renames, or removals stay accurate without polling in the background.
  useEffect(() => {
    if (!state.open) return
    let cancelled = false
    void loadSavedCommandMenuLocations().then(next => {
      if (!cancelled) setLocations(next)
    })
    return () => { cancelled = true }
  }, [state.open])

  const deps: CommandMenuDeps = useMemo(() => ({
    sessions: () => api()?.sessions?.() ?? [],
    locations: () => locations,
    currentScope: () => api()?.currentScope?.() ?? null,
    projectLabelForSession: (session: Record<string, unknown>) => api()?.projectLabelForSession?.(session) ?? null,
    searchSessions: (request) => (window as any).klaus?.session?.search
      ? (window as any).klaus.session.search(request)
      : Promise.resolve({ items: [], hasMore: false }),
    cancelSearch: (operationId) => (window as any).klaus?.session?.cancelSearch
      ? (window as any).klaus.session.cancelSearch(operationId)
      : Promise.resolve({ cancelled: false }),
    switchSession: (id: string) => { (window as any).klausSwitchSession?.(id) },
    openSearchHit: (hit: CommandMenuContentHit) => {
      if (typeof api()?.openSearchHit === 'function') {
        void api().openSearchHit(hit)
      } else {
        (window as any).klausSwitchSession?.(hit.sessionId)
      }
    },
    openLocation: (location: CommandMenuLocation) => { openCommandMenuLocation(location) },
    newChat: () => { api()?.newChat?.() },
    openFolder: () => { api()?.openFolder?.() },
    openFile: (path: string) => { openWorkspaceFilePath(path) },
    modelSnapshot: () => getMainModelPaletteBridge()?.getSnapshot() ?? null,
    selectModel: (value: string) => { void getMainModelPaletteBridge()?.selectModel(value) },
    selectThinkingLevel: (level: string) => { void getMainModelPaletteBridge()?.selectThinkingLevel(level) },
    themeChoice: () => currentThemeChoice(),
    selectTheme: (choice: ThemeChoice) => { void (window as any).setAppearanceThemeChoice?.(choice) },
    keybindingActions: () => (window as any).klausKeybindingActions,
  }), [locations])

  useEffect(() => {
    const button = document.getElementById('titlebar-search')
    if (!button) return
    const onClick = () => setState(prev => prev.open && prev.intent
      ? { ...prev, open: false }
      : { open: true, mode: 'root', intent: true, query: '', highlighted: 0 })
    button.addEventListener('click', onClick)
    return () => button.removeEventListener('click', onClick)
  }, [])

  // Programmatic entry for keybinding commands. `openCommandMenu` opens the
  // unified root panel; `searchFiles` opens straight into file mode.
  useEffect(() => {
    const w = window as any
    w.klausOpenCommandMenu = () => setState({ open: true, mode: 'root', intent: false, query: '', highlighted: 0 })
    w.klausOpenCommandMenuInFilesMode = () => setState({ open: true, mode: 'files', intent: false, query: '', highlighted: 0 })
    return () => { delete w.klausOpenCommandMenu; delete w.klausOpenCommandMenuInFilesMode }
  }, [])

  return (
    <CommandMenu
      open={state.open}
      mode={state.mode}
      chatSearchIntent={state.intent}
      query={state.query}
      highlighted={state.highlighted}
      deps={deps}
      onQueryChange={query => setState(prev => ({ ...prev, query, highlighted: 0 }))}
      onModeChange={mode => setState(prev => ({ ...prev, mode, query: '', highlighted: 0 }))}
      onHighlightedChange={highlighted => setState(prev => ({ ...prev, highlighted }))}
      onClose={close}
    />
  )
}

export function mountCommandMenu(): void {
  mountBrowserSecretFillDialogs()
  mountComputerUseQuotaGuard()
  mountComputerUseStatusPill()
  const host = document.getElementById('command-menu-host')
  if (!host) return
  createRoot(host).render(<Host />)
}
