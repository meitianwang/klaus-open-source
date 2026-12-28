import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import {
  mountComputerUseStatusPill,
  resolveControlPillPhase,
  type ControlStatusSnapshot,
} from './computer-use-status-pill'

describe('Screen Companion #primary-rail icon launcher', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevNode = (globalThis as any).Node
  let domWindow: Window

  beforeAll(() => {
    domWindow = new Window({ url: 'http://localhost/' })
    ;(globalThis as any).window = domWindow
    ;(globalThis as any).document = domWindow.document
    ;(globalThis as any).HTMLElement = domWindow.HTMLElement
    ;(globalThis as any).Node = domWindow.Node
  })

  afterAll(() => {
    ;(globalThis as any).window = prevWindow
    ;(globalThis as any).document = prevDocument
    ;(globalThis as any).Node = prevNode
  })

  test('resolveControlPillPhase maps all four states accurately', () => {
    expect(resolveControlPillPhase(null)).toBe('idle')
    expect(resolveControlPillPhase({ mode: 'new-conversation', guideCount: 0 })).toBe('idle')
    expect(resolveControlPillPhase({ mode: 'control-companion', status: 'controlling', guideCount: 0 })).toBe('controlling')
    expect(resolveControlPillPhase({ mode: 'control-companion', status: 'guiding', guideCount: 2 })).toBe('guiding')
    expect(resolveControlPillPhase({ mode: 'control-companion', status: 'paused', guideCount: 0 })).toBe('paused')
  })

  test('binds four-state indicator on #btn-rail-screen-companion, hides when companionEnabled is false, and opens right-click settings menu', async () => {
    domWindow.document.body.innerHTML = `
      <nav id="primary-rail">
        <div class="primary-rail-bottom">
          <button type="button" class="primary-rail-btn primary-rail-screen-companion" id="btn-rail-screen-companion"
            data-cu-status-pill="idle" aria-label="Screen Companion"></button>
        </div>
      </nav>
    `
    let pushControl: ((next: ControlStatusSnapshot) => void) | undefined
    let opened = 0
    let settingsOpened = 0
    const stopped: Array<string | undefined> = []
    const unmount = mountComputerUseStatusPill({
      getState: async () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled: true }),
      subscribeControl: handler => { pushControl = handler; return () => {} },
      openCompanion: async () => { opened++ },
      stopCompanion: async id => { stopped.push(id) },
      openSettings: () => { settingsOpened++ },
    })

    await new Promise(resolve => setTimeout(resolve, 10))
    const btn = domWindow.document.getElementById('btn-rail-screen-companion') as unknown as HTMLButtonElement
    expect(btn.hidden).toBe(false)
    expect(btn.dataset.cuStatusPill).toBe('idle')
    expect(btn.getAttribute('data-klaus-tooltips')).toBeNull()
    expect(btn.getAttribute('data-klaus-tip-placement')).toBeNull()
    btn.click()
    expect(opened).toBe(1)

    // Disabling Screen Companion hides the idle rail launcher.
    pushControl?.({ mode: 'new-conversation', guideCount: 0, companionEnabled: false })
    expect(btn.hidden).toBe(true)

    // Active controlling state re-shows button with localized aria-label and no hover tooltip (sidebar tooltip policy).
    pushControl?.({ mode: 'control-companion', sessionId: 'sess-9', status: 'controlling', guideCount: 0, appName: 'Safari', companionEnabled: true })
    expect(btn.hidden).toBe(false)
    expect(btn.dataset.cuStatusPill).toBe('controlling')
    expect(btn.getAttribute('aria-label')).toContain('Safari')
    expect(btn.getAttribute('title')).toBeNull()
    expect(btn.dataset.klausTip).toBeUndefined()

    // Right-click opens anchored menu with Open, Stop, and Settings entries.
    btn.dispatchEvent(new domWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true }) as unknown as Event)
    const items = Array.from(domWindow.document.querySelectorAll('[data-cu-rail-menu="open"] [role="menuitem"]')) as unknown as HTMLButtonElement[]
    expect(items.length).toBe(3)
    items[2]!.click()
    expect(settingsOpened).toBe(1)
    expect(domWindow.document.querySelector('[data-cu-rail-menu="open"]')).toBeNull()

    // Right-click again and trigger Stop.
    btn.dispatchEvent(new domWindow.MouseEvent('contextmenu', { bubbles: true, cancelable: true }) as unknown as Event)
    const activeItems = Array.from(domWindow.document.querySelectorAll('[data-cu-rail-menu="open"] [role="menuitem"]')) as unknown as HTMLButtonElement[]
    activeItems[1]!.click()
    expect(stopped).toEqual(['sess-9'])

    // Guiding and paused states update data attribute cleanly.
    pushControl?.({ mode: 'control-companion', status: 'guiding', guideCount: 2, companionEnabled: true })
    expect(btn.dataset.cuStatusPill).toBe('guiding')
    pushControl?.({ mode: 'control-companion', status: 'paused', guideCount: 0, companionEnabled: true })
    expect(btn.dataset.cuStatusPill).toBe('paused')

    unmount()
  })
})
