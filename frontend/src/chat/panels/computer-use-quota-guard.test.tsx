import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import type { QuotaGuardEventPayload } from './computer-use-quota-guard'

let act: typeof import('react').act
let mountComputerUseQuotaGuard: typeof import('./computer-use-quota-guard').mountComputerUseQuotaGuard

let happyWindow: Window
const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
const GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLButtonElement',
  'Node',
  'Event',
  'MouseEvent',
  'CustomEvent',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const

beforeAll(async () => {
  happyWindow = new Window({ url: 'http://localhost/' })
  const host = globalThis as Record<string, unknown>
  for (const key of GLOBAL_KEYS) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  host.window = happyWindow
  host.document = happyWindow.document
  host.navigator = happyWindow.navigator
  host.HTMLElement = happyWindow.HTMLElement
  host.HTMLButtonElement = happyWindow.HTMLButtonElement
  host.Node = happyWindow.Node
  host.Event = happyWindow.Event
  host.MouseEvent = happyWindow.MouseEvent
  host.CustomEvent = happyWindow.CustomEvent
  host.MutationObserver = happyWindow.MutationObserver
  host.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow)
  host.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number
  host.cancelAnimationFrame = (id: number) => clearTimeout(id)
  host.IS_REACT_ACT_ENVIRONMENT = true
  ;(happyWindow as unknown as Record<string, unknown>).currentLang = 'zh'

  const reactMod = await import('react')
  act = reactMod.act
  const mod = await import('./computer-use-quota-guard')
  mountComputerUseQuotaGuard = mod.mountComputerUseQuotaGuard
})

afterEach(() => {
  happyWindow.document.body.innerHTML = ''
})

afterAll(() => {
  happyWindow.close()
  for (const key of GLOBAL_KEYS) {
    const desc = savedGlobals.get(key)
    if (desc) Object.defineProperty(globalThis, key, desc)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})

describe('ComputerUseQuotaGuardController', () => {
  test('renders 10-40% light notice, 50% pause prompt with mic-muted indicator and candidates, and dispatches user decision', async () => {
    let listener: ((event: QuotaGuardEventPayload) => void) | null = null
    const responses: Array<Record<string, unknown>> = []
    let unmount: () => void = () => {}

    await act(async () => {
      unmount = mountComputerUseQuotaGuard({
        subscribe: handler => {
          listener = handler
          return () => { listener = null }
        },
        respond: async payload => {
          responses.push(payload)
          return { ok: true }
        },
      })
    })

    await act(async () => {
      listener?.({
        kind: 'notice',
        sessionId: 's1',
        source: 'codex',
        usedPercent: 30,
        thresholdPercent: 30,
        estimated: false,
      })
    })
    expect(happyWindow.document.querySelector('[data-quota-guard-notice="true"]')?.textContent).toContain('30%')

    await act(async () => {
      listener?.({
        kind: 'prompt',
        promptId: 'p-50',
        sessionId: 's1',
        source: 'codex',
        usedPercent: 52,
        pausePercent: 50,
        windowLabel: '5h',
        estimated: false,
        voiceMuted: true,
        candidates: [
          { source: 'antigravity', modelRef: 'antigravity:gemini-2.5-flash', remainingPercent: 95, supportsVision: true },
          { source: 'custom', modelRef: 'custom:deepseek-reasoner', remainingPercent: 100, supportsVision: false },
        ],
      })
    })

    const promptEl = happyWindow.document.querySelector('[data-quota-guard-prompt="p-50"]')
    expect(promptEl).not.toBeNull()
    expect(happyWindow.document.querySelector('[data-quota-guard-mic-muted="true"]')).not.toBeNull()
    expect(happyWindow.document.querySelector('[data-quota-candidate="antigravity:gemini-2.5-flash"]')?.textContent).toContain('95%')
    expect(happyWindow.document.querySelector('[data-quota-candidate="custom:deepseek-reasoner"]')?.textContent).toContain('AX')

    const switchBtn = happyWindow.document.querySelector('[data-quota-candidate="antigravity:gemini-2.5-flash"]') as unknown as { click(): void }
    await act(async () => {
      switchBtn.click()
    })
    expect(responses).toEqual([
      { promptId: 'p-50', decision: 'switch_model', modelRef: 'antigravity:gemini-2.5-flash' },
    ])
    expect(happyWindow.document.querySelector('[data-quota-guard-prompt="p-50"]')).toBeNull()

    await act(async () => { unmount() })
  })
})
