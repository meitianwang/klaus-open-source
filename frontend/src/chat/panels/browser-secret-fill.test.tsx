import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import type {
  BrowserSecretFillAnswer,
  BrowserSecretFillAnswerAck,
  BrowserSecretFillCancelled,
  BrowserSecretFillRequest,
} from '../../../../contracts/browser-secret-fill'

let React: typeof import('react')
let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
let BrowserSecretFillDialog: typeof import('./browser-secret-fill').BrowserSecretFillDialog
let mountBrowserSecretFillDialogs: typeof import('./browser-secret-fill').mountBrowserSecretFillDialogs
let browserSecretFillText: typeof import('../../i18n/browser-secret-fill-messages').browserSecretFillText

let happyWindow: Window
const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
const GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Node',
  'Event',
  'InputEvent',
  'MouseEvent',
  'KeyboardEvent',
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
  host.HTMLInputElement = happyWindow.HTMLInputElement
  host.Node = happyWindow.Node
  host.Event = happyWindow.Event
  host.InputEvent = happyWindow.InputEvent
  host.MouseEvent = happyWindow.MouseEvent
  host.KeyboardEvent = happyWindow.KeyboardEvent
  host.CustomEvent = happyWindow.CustomEvent
  host.MutationObserver = happyWindow.MutationObserver
  host.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow)
  host.requestAnimationFrame = (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0)
  host.cancelAnimationFrame = (id: number) => clearTimeout(id)
  host.IS_REACT_ACT_ENVIRONMENT = true
  ;(happyWindow as unknown as { currentLang?: string }).currentLang = 'en'

  React = await import('react')
  act = React.act
  createRoot = (await import('react-dom/client')).createRoot
  const mod = await import('./browser-secret-fill')
  const copyMod = await import('../../i18n/browser-secret-fill-messages')
  BrowserSecretFillDialog = mod.BrowserSecretFillDialog
  mountBrowserSecretFillDialogs = mod.mountBrowserSecretFillDialogs
  browserSecretFillText = copyMod.browserSecretFillText
})

afterEach(() => {
  happyWindow.document.body.innerHTML = ''
  try { happyWindow.localStorage.clear() } catch {}
})

afterAll(async () => {
  try { await happyWindow.happyDOM.close() } catch {}
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete (globalThis as Record<string, unknown>)[key]
  }
  savedGlobals.clear()
})

function makeRequest(overrides: Partial<BrowserSecretFillRequest> = {}): BrowserSecretFillRequest {
  return {
    requestId: 'bsf-test-1',
    sessionId: 'sess-alpha',
    origin: 'https://auth.example.com',
    hostname: 'auth.example.com',
    pageUrl: 'https://auth.example.com/verify/2fa',
    pageTitle: 'Verify sign-in',
    fieldLabel: '6-digit verification code',
    fieldHint: 'Enter the code from your authenticator app.',
    kind: 'otp',
    clear: true,
    expiresAtMs: Date.now() + 120_000,
    ...overrides,
  }
}

async function setReactInputValue(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    input.focus?.()
    input.dispatchEvent(new happyWindow.Event('focusin', { bubbles: true }) as unknown as Event)
    input.dispatchEvent(new happyWindow.KeyboardEvent('keydown', { key: 'a', bubbles: true }) as unknown as Event)
    const setter = Object.getOwnPropertyDescriptor(happyWindow.HTMLInputElement.prototype, 'value')?.set
    if (setter) setter.call(input, value)
    else input.value = value
    input.dispatchEvent(new happyWindow.InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }) as unknown as Event)
    input.dispatchEvent(new happyWindow.Event('change', { bubbles: true }) as unknown as Event)
    input.dispatchEvent(new happyWindow.KeyboardEvent('keyup', { key: 'a', bubbles: true }) as unknown as Event)
  })
}

async function clickNode(node: Element): Promise<void> {
  await act(async () => {
    node.dispatchEvent(new happyWindow.MouseEvent('click', { bubbles: true }) as unknown as Event)
  })
}

describe('browser secret-fill dialog', () => {
  test('provides complete bilingual copy across all sensitive kinds', () => {
    for (const lang of ['en', 'zh'] as const) {
      expect(browserSecretFillText(lang, 'secret_fill_title').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_privacy_note').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_kind_password').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_kind_otp').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_kind_pin').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_kind_api_key').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_kind_secret').length).toBeGreaterThan(0)
      expect(browserSecretFillText(lang, 'secret_fill_queue_more', { count: 2 })).toContain('2')
    }
  })

  test('renders masked password input, target site verification, reveal toggle, and no forbidden controls or tooltips', async () => {
    const container = happyWindow.document.createElement('div')
    happyWindow.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    const request = makeRequest({ submit: true })

    await act(async () => {
      root.render(
        React.createElement(BrowserSecretFillDialog, {
          request,
          queuedCount: 1,
          onSubmit: async () => ({ ok: true, settled: true, status: 'filled' as const }),
          onCancel: () => {},
          onDismiss: () => {},
        }),
      )
    })

    const dialog = happyWindow.document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('aria-modal')).toBe('true')
    expect(happyWindow.document.querySelector('[data-klaus-native-suspend]')).not.toBeNull()

    expect(happyWindow.document.querySelector('[data-secret-fill-host]')?.textContent).toBe('auth.example.com')
    expect(happyWindow.document.querySelector('[data-secret-fill-url]')?.textContent).toBe('https://auth.example.com/verify/2fa')
    expect(dialog?.textContent).toContain('6-digit verification code')
    expect(dialog?.textContent).toContain('Verify sign-in')

    const input = happyWindow.document.querySelector('[data-secret-fill-input]') as unknown as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('off')
    expect(input.getAttribute('spellcheck')).toBe('false')

    const toggle = happyWindow.document.querySelector('[data-secret-fill-toggle]') as unknown as HTMLButtonElement
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBeTruthy()

    await clickNode(toggle as unknown as Element)
    expect(input.type).toBe('text')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')

    await clickNode(toggle as unknown as Element)
    expect(input.type).toBe('password')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')

    // Interaction guardrails: zero <select>, zero title, zero data-klaus-tip
    expect(dialog?.querySelectorAll('select').length).toBe(0)
    expect(dialog?.querySelectorAll('[title]').length).toBe(0)
    expect(dialog?.querySelectorAll('[data-klaus-tip]').length).toBe(0)

    await act(async () => {
      root.unmount()
    })
  })

  test('submitting immediately wipes input state and DOM before IPC resolves and leaves zero plaintext trace', async () => {
    const SECRET = 'OTP-948271-XZQ'
    let resolveSubmit!: (ack: BrowserSecretFillAnswerAck) => void
    const submitted: BrowserSecretFillAnswer[] = []
    let onRequestCb: ((req: BrowserSecretFillRequest) => void) | null = null

    let unmount!: () => void
    await act(async () => {
      unmount = mountBrowserSecretFillDialogs({
        onSecretFillRequest(cb) {
          onRequestCb = cb
          return () => { onRequestCb = null }
        },
        onSecretFillCancelled() {
          return () => {}
        },
        answerSecretFill(payload) {
          submitted.push({ ...payload })
          return new Promise<BrowserSecretFillAnswerAck>(resolve => { resolveSubmit = resolve })
        },
      })
    })

    const request = makeRequest()
    await act(async () => {
      onRequestCb?.(request)
    })

    const input = happyWindow.document.querySelector('[data-secret-fill-input]') as unknown as HTMLInputElement
    const toggle = happyWindow.document.querySelector('[data-secret-fill-toggle]') as unknown as HTMLButtonElement
    const confirm = happyWindow.document.querySelector('[data-secret-fill-confirm]') as unknown as HTMLButtonElement
    expect(confirm.disabled).toBe(true)

    await clickNode(toggle as unknown as Element)
    await setReactInputValue(input, SECRET)
    expect(input.type).toBe('text')
    expect(confirm.disabled).toBe(false)

    await clickNode(confirm as unknown as Element)

    // While IPC is still pending, plaintext is already wiped from input and masked again.
    expect(submitted.length).toBe(1)
    expect(submitted[0]).toEqual({
      requestId: request.requestId,
      sessionId: request.sessionId,
      action: 'submit',
      value: SECRET,
    })
    expect(input.value).toBe('')
    expect(input.type).toBe('password')
    expect(happyWindow.document.body.innerHTML).not.toContain(SECRET)
    expect(happyWindow.document.body.textContent).not.toContain(SECRET)

    await act(async () => {
      resolveSubmit({ ok: true, settled: true, status: 'filled' })
    })

    expect(happyWindow.document.querySelector('[role="dialog"]')).toBeNull()
    expect(happyWindow.document.body.innerHTML).not.toContain(SECRET)
    expect(JSON.stringify(happyWindow.localStorage)).not.toContain(SECRET)

    await act(async () => {
      unmount()
    })
  })

  test('cancelling sends cancel action without value, wipes typed secret, and advances queue', async () => {
    const SECRET = 'PIN-778899'
    const answers: BrowserSecretFillAnswer[] = []
    let onRequestCb: ((req: BrowserSecretFillRequest) => void) | null = null

    let unmount!: () => void
    await act(async () => {
      unmount = mountBrowserSecretFillDialogs({
        onSecretFillRequest(cb) {
          onRequestCb = cb
          return () => { onRequestCb = null }
        },
        onSecretFillCancelled() {
          return () => {}
        },
        async answerSecretFill(payload) {
          answers.push({ ...payload })
          return { ok: true, settled: true, status: 'cancelled' }
        },
      })
    })

    await act(async () => {
      onRequestCb?.(makeRequest({ requestId: 'bsf-q1', fieldLabel: 'First PIN', kind: 'pin' }))
      onRequestCb?.(makeRequest({ requestId: 'bsf-q2', fieldLabel: 'Second API Key', kind: 'api_key' }))
    })

    expect(happyWindow.document.querySelector('[data-secret-fill-queue-count]')?.getAttribute('data-secret-fill-queue-count')).toBe('1')
    const input = happyWindow.document.querySelector('[data-secret-fill-input]') as unknown as HTMLInputElement
    await setReactInputValue(input, SECRET)

    const cancelBtn = happyWindow.document.querySelector('[data-secret-fill-cancel]') as unknown as HTMLButtonElement
    await clickNode(cancelBtn as unknown as Element)

    expect(answers).toEqual([{ requestId: 'bsf-q1', sessionId: 'sess-alpha', action: 'cancel' }])
    expect(happyWindow.document.body.innerHTML).not.toContain(SECRET)

    const nextInput = happyWindow.document.querySelector('[data-secret-fill-input]') as unknown as HTMLInputElement
    expect(nextInput).not.toBeNull()
    expect(nextInput.value).toBe('')
    expect(happyWindow.document.querySelector('[role="dialog"]')?.textContent).toContain('Second API Key')

    await act(async () => {
      unmount()
    })
  })

  test('displays anti-phishing error banner on cross-origin navigation push and closes cleanly on Close', async () => {
    let onRequestCb: ((req: BrowserSecretFillRequest) => void) | null = null
    let onCancelledCb: ((ev: BrowserSecretFillCancelled) => void) | null = null

    let unmount!: () => void
    await act(async () => {
      unmount = mountBrowserSecretFillDialogs({
        onSecretFillRequest(cb) {
          onRequestCb = cb
          return () => { onRequestCb = null }
        },
        onSecretFillCancelled(cb) {
          onCancelledCb = cb
          return () => { onCancelledCb = null }
        },
        async answerSecretFill() {
          return { ok: true, settled: true, status: 'cancelled' }
        },
      })
    })

    await act(async () => {
      onRequestCb?.(makeRequest({ requestId: 'bsf-origin-1' }))
    })

    await act(async () => {
      onCancelledCb?.({ requestId: 'bsf-origin-1', reason: 'origin_changed' })
    })

    const alert = happyWindow.document.querySelector('[data-secret-fill-error]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('different origin')
    expect(happyWindow.document.querySelector('[data-secret-fill-input]')).toBeNull()

    const closeBtn = happyWindow.document.querySelector('[data-secret-fill-close]') as unknown as HTMLButtonElement
    expect(closeBtn).not.toBeNull()
    await clickNode(closeBtn as unknown as Element)
    expect(happyWindow.document.querySelector('[role="dialog"]')).toBeNull()

    await act(async () => {
      unmount()
    })
  })
})
