import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WINDOWS_TS = readFileSync(
  fileURLToPath(new URL('../../../main/app/windows.ts', import.meta.url)),
  'utf8',
)
const STYLES_CSS = readFileSync(
  fileURLToPath(new URL('../../css/styles.css', import.meta.url)),
  'utf8',
)
const TRANSCRIPT_CSS = readFileSync(
  fileURLToPath(new URL('./transcript/transcript.module.css', import.meta.url)),
  'utf8',
)

describe('foreground GPU & high-refresh streaming optimizations', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  let streamMod: typeof import('./stream-store')

  beforeAll(async () => {
    ;(globalThis as any).window ??= {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    }
    ;(globalThis as any).document ??= {
      visibilityState: 'visible',
      documentElement: { setAttribute() {}, dataset: {}, classList: { toggle() {} }, style: { setProperty() {} } },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll: () => [],
    }
    streamMod = await import('./stream-store')
  })

  afterAll(() => {
    ;(globalThis as any).window = prevWindow
    ;(globalThis as any).document = prevDocument
  })

  test('keeps main and artifact windows opaque so macOS WindowServer retains occlusion culling', () => {
    const mainStart = WINDOWS_TS.indexOf('export function createMainWindow')
    const artifactStart = WINDOWS_TS.indexOf('export function createArtifactWindow')
    const quickStart = WINDOWS_TS.indexOf('export function createQuickInputWindow')
    expect(mainStart).toBeGreaterThan(0)
    expect(artifactStart).toBeGreaterThan(mainStart)
    expect(quickStart).toBeGreaterThan(artifactStart)

    const mainBlock = WINDOWS_TS.slice(mainStart, artifactStart)
    const artifactBlock = WINDOWS_TS.slice(artifactStart, quickStart)
    expect(mainBlock).toContain('transparent: false,')
    expect(mainBlock).toContain('backgroundColor: defaultOpaqueBackgroundColor(),')
    expect(artifactBlock).toContain('transparent: false,')
    expect(artifactBlock).toContain('backgroundColor: defaultOpaqueBackgroundColor(),')

    expect(STYLES_CSS).toContain('body {\n  height: 100vh;\n  overflow: hidden;\n  background: var(--bg-under);\n}')
    expect(STYLES_CSS).toContain('#app {\n  display: flex;\n  height: 100vh;\n  position: relative;\n  background: var(--bg);\n}')
  })

  test('steps turn-work-shimmer instead of repainting background-position at full panel refresh rate', () => {
    expect(TRANSCRIPT_CSS).toContain('animation: turn-work-shimmer 1.4s steps(28, end) infinite;')
    expect(TRANSCRIPT_CSS).not.toContain('animation: turn-work-shimmer 1.4s ease-in-out infinite;')
  })

  test('suppresses store notifications on incomplete tool_input_delta no-op patches', () => {
    const { chatStreamStore, getSessionStream, ingestChatEvent, retireSessionStream } = streamMod
    const sessionId = 'gpu-noop-patch-session'
    try {
      ingestChatEvent({ type: 'turn_start', sessionId, turnId: 'turn-1' })
      ingestChatEvent({ type: 'tool_start', sessionId, turnId: 'turn-1', toolCallId: 'call-1', toolName: 'bash', input: {} })

      let notifications = 0
      const unsub = chatStreamStore.subscribe(() => { notifications++ })
      try {
        for (const fragment of ['{', '{"cmd":', '{"cmd":"echo ', '{"cmd":"echo hi"']) {
          ingestChatEvent({ type: 'tool_input_delta', sessionId, turnId: 'turn-1', toolCallId: 'call-1', delta: fragment })
        }
        expect(notifications).toBe(0)

        ingestChatEvent({ type: 'tool_input_delta', sessionId, turnId: 'turn-1', toolCallId: 'call-1', delta: '{"cmd":"echo hi"}' })
        expect(notifications).toBe(1)
        expect(getSessionStream(sessionId).tools['call-1']?.args).toEqual({ cmd: 'echo hi' })
      } finally {
        unsub()
      }
    } finally {
      retireSessionStream(sessionId)
    }
  })

  test('throttles foreground rAF delta bursts below 144 Hz while keeping leading frame immediate', () => {
    const { chatStreamStore, flushChatFrames, getSessionStream, ingestChatEvent, ingestChatFrameEvent, retireSessionStream } = streamMod
    const sessionId = 'gpu-144hz-burst-session'
    const savedWindow = (globalThis as any).window
    const savedDocument = (globalThis as any).document
    const savedPerformance = (globalThis as any).performance

    let nowMs = 10_000
    let rafSeq = 0
    const rafQueue = new Map<number, FrameRequestCallback>()
    const timers: Array<{ id: number; due: number; fn: () => void; cleared?: boolean }> = []
    let timerSeq = 0
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout

    ;(globalThis as any).performance = { now: () => nowMs }
    ;(globalThis as any).document = {
      ...savedDocument,
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    }
    ;(globalThis as any).window = {
      ...savedWindow,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = ++rafSeq
        rafQueue.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id: number) => { rafQueue.delete(id) },
      addEventListener() {},
      removeEventListener() {},
    }
    ;(globalThis as any).setTimeout = ((fn: () => void, ms?: number) => {
      const entry = { id: ++timerSeq, due: nowMs + (Number(ms) || 0), fn }
      timers.push(entry)
      return entry.id as any
    }) as any
    ;(globalThis as any).clearTimeout = ((id: any) => {
      const found = timers.find(t => t.id === id)
      if (found) found.cleared = true
    }) as any

    const stepVsync144Hz = () => {
      nowMs += 6.94
      for (const timer of [...timers]) {
        if (!timer.cleared && timer.due <= nowMs) {
          timer.cleared = true
          timer.fn()
        }
      }
      const pendingRafs = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of pendingRafs) cb(nowMs)
    }

    try {
      ingestChatEvent({ type: 'turn_start', sessionId, turnId: 'turn-144' })
      let flushes = 0
      const unsub = chatStreamStore.subscribe(() => { flushes++ })
      try {
        for (let frame = 0; frame < 144; frame++) {
          ingestChatFrameEvent({
            type: 'text_delta',
            sessionId,
            turnId: 'turn-144',
            messageId: 'msg-144',
            phase: 'final_answer',
            text: 'x',
          })
          stepVsync144Hz()
          if (frame === 0) {
            expect(flushes).toBe(1)
          }
        }
        flushChatFrames()
        expect(flushes).toBeGreaterThanOrEqual(25)
        expect(flushes).toBeLessThanOrEqual(40)
        const text = getSessionStream(sessionId).liveUnits
          .filter((u: any) => u.type === 'live-text')
          .map((u: any) => u.text)
          .join('')
        expect(text.length).toBe(144)
      } finally {
        unsub()
      }
    } finally {
      flushChatFrames()
      retireSessionStream(sessionId)
      ;(globalThis as any).window = savedWindow
      ;(globalThis as any).document = savedDocument
      ;(globalThis as any).performance = savedPerformance
      ;(globalThis as any).setTimeout = origSetTimeout
      ;(globalThis as any).clearTimeout = origClearTimeout
    }
  })
})
