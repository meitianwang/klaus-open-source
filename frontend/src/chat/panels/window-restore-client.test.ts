import { describe, expect, test } from 'bun:test'
import {
  createWindowRestoreClient,
  isBrowserSurfaceFocused,
  pruneEvictedWindowStorage,
  resolveRestoredSessionTarget,
} from './window-restore-client'
import { WINDOW_RESTORE_MESSAGES } from '../../i18n/window-restore-messages'
import type { WindowRestoreBootstrap } from '../../../../contracts/window-restore'

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>()
  get length(): number { return this.map.size }
  clear(): void { this.map.clear() }
  getItem(key: string): string | null { return this.map.get(key) ?? null }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null }
  removeItem(key: string): void { this.map.delete(key) }
  setItem(key: string, value: string): void { this.map.set(key, value) }
}

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

describe('window-restore-client', () => {
  test('prunes only localStorage keys belonging to evicted window IDs', () => {
    const storage = new MemoryStorage()
    storage.setItem('klaus_welcome_draft', 'primary draft')
    storage.setItem(`klaus.window.${UUID_A}.klaus_welcome_draft`, 'evicted draft')
    storage.setItem(`klaus.window.${UUID_A}.klaus_sidebar_width`, '260')
    storage.setItem(`klaus.window.${UUID_B}.klaus_welcome_draft`, 'live draft')

    const removed = pruneEvictedWindowStorage([UUID_A], storage)
    expect(removed).toBe(2)
    expect(storage.getItem('klaus_welcome_draft')).toBe('primary draft')
    expect(storage.getItem(`klaus.window.${UUID_A}.klaus_welcome_draft`)).toBeNull()
    expect(storage.getItem(`klaus.window.${UUID_A}.klaus_sidebar_width`)).toBeNull()
    expect(storage.getItem(`klaus.window.${UUID_B}.klaus_welcome_draft`)).toBe('live draft')
  })

  test('resolves active session when live, and safely falls back when deleted, archived, or workdir missing', () => {
    const base: WindowRestoreBootstrap = {
      windowId: UUID_A,
      activeSessionId: 'session-live',
      workdir: '/proj/a',
      workspaceId: null,
    }
    const sessions = [
      { id: 'session-live', archived: false },
      { id: 'session-archived', archived: true },
    ]
    const locations = { workdirs: new Set(['/proj/a']), workspaceIds: new Set(['ws-1']) }

    expect(resolveRestoredSessionTarget(base, sessions, locations)).toEqual({
      kind: 'session',
      sessionId: 'session-live',
    })

    // Archived session falls back to new chat in valid workdir.
    expect(resolveRestoredSessionTarget({ ...base, activeSessionId: 'session-archived' }, sessions, locations)).toEqual({
      kind: 'fallback-new-chat',
      reason: 'session-unavailable',
      workdir: '/proj/a',
      workspaceId: null,
    })

    // Deleted session + unavailable workdir falls back to default new chat without crashing.
    expect(resolveRestoredSessionTarget({ ...base, activeSessionId: 'session-deleted', workdir: '/removed/dir' }, sessions, locations)).toEqual({
      kind: 'fallback-new-chat',
      reason: 'session-unavailable',
      workdir: null,
      workspaceId: null,
    })

    // Welcome screen with removed workdir sets workdirFallback flag.
    expect(resolveRestoredSessionTarget({ ...base, activeSessionId: null, workdir: '/removed/dir' }, sessions, locations)).toEqual({
      kind: 'new-chat',
      workdir: null,
      workspaceId: null,
      workdirFallback: true,
    })
  })

  test('detects browser panel chrome focus for layered Cmd/Ctrl+Shift+T routing', () => {
    expect(isBrowserSurfaceFocused(null)).toBe(false)
    const fakeUrlInput = { id: 'browser-url-input', closest: () => null } as unknown as HTMLElement
    expect(isBrowserSurfaceFocused({ activeElement: fakeUrlInput } as unknown as Document)).toBe(true)

    const fakeInsidePanel = {
      id: 'tab-btn',
      closest: (selector: string) => selector.includes('#browser-panel') ? {} : null,
    } as unknown as HTMLElement
    expect(isBrowserSurfaceFocused({ activeElement: fakeInsidePanel } as unknown as Document)).toBe(true)

    const fakeComposer = { id: 'input', closest: () => null } as unknown as HTMLElement
    expect(isBrowserSurfaceFocused({ activeElement: fakeComposer } as unknown as Document)).toBe(false)
  })

  test('bootstraps restored window, prunes evicted storage, opens browser panel, and survives switchSession failure', async () => {
    const storage = new MemoryStorage()
    storage.setItem(`klaus.window.${UUID_B}.klaus_welcome_draft`, 'stale')
    const notices: string[] = []
    const newChatCalls: Array<{ workdir?: string | null; workspaceId?: string | null }> = []
    let browserOpened = 0
    let layoutApplied = false
    const reports: unknown[] = []

    const client = createWindowRestoreClient({
      readState: () => ({ activeSessionId: null, sidebarCollapsed: false }),
      getSessions: () => [{ id: 'session-1', archived: false }],
      applyLayout: () => { layoutApplied = true },
      switchSession: async () => { throw new Error('session unreadable') },
      enterNewChatState: opts => { newChatCalls.push(opts ?? {}) },
      openBrowserPanel: () => { browserOpened += 1 },
      showNotice: msg => { notices.push(msg) },
      consumeRestoreState: async () => ({
        bootstrap: {
          windowId: UUID_A,
          activeSessionId: 'session-1',
          sidebarCollapsed: true,
          sidebarWidth: 280,
          rightPanelWidth: 440,
          browser: {
            conversationId: 'session-1',
            tabs: [{ url: 'https://example.com', title: 'Example', active: true }],
            closedTabs: [],
            visible: true,
          },
        },
        evictedWindowIds: [UUID_B],
      }),
      reportState: snapshot => { reports.push(snapshot) },
      storage,
    })

    const restored = await client.bootstrap()
    expect(restored).toBe(true)
    expect(layoutApplied).toBe(true)
    expect(storage.getItem(`klaus.window.${UUID_B}.klaus_welcome_draft`)).toBeNull()
    expect(newChatCalls.length).toBe(1)
    expect(notices.length).toBe(1)
    expect(browserOpened).toBe(1)
    expect(reports.length).toBe(1)
    client.dispose()
  })

  test('passes preferBrowserTab and conversationId through runReopenClosed and exposes complete en/zh copy', async () => {
    const calls: unknown[] = []
    let openedNew = 0
    const client = createWindowRestoreClient({
      readState: () => ({ activeSessionId: 'conv-42' }),
      getSessions: () => [],
      switchSession: async () => true,
      enterNewChatState: () => {},
      reopenClosed: async opts => {
        calls.push(opts)
        return { ok: true, action: 'reopened-browser-tab', url: 'https://example.com' }
      },
      openNewWindow: async () => { openedNew += 1 },
    })

    const res = await client.runReopenClosed({ preferBrowserTab: true })
    expect(res.action).toBe('reopened-browser-tab')
    expect(calls).toEqual([{ preferBrowserTab: true, conversationId: 'conv-42' }])
    await client.runNewWindow()
    expect(openedNew).toBe(1)
    client.dispose()

    expect(Object.keys(WINDOW_RESTORE_MESSAGES.en).sort()).toEqual(Object.keys(WINDOW_RESTORE_MESSAGES.zh).sort())
    for (const [k, v] of Object.entries(WINDOW_RESTORE_MESSAGES.en)) {
      expect(v.trim().length).toBeGreaterThan(0)
      expect(WINDOW_RESTORE_MESSAGES.zh[k]?.trim().length).toBeGreaterThan(0)
    }
  })
})
