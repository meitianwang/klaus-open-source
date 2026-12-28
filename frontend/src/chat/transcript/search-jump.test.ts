import { afterEach, describe, expect, test } from 'bun:test'
import { applySearchJumpHighlight, clearSearchJumpHighlight, openSubagentSearchJump } from './search-jump'

const originalWindow = (globalThis as any).window
const originalDocument = (globalThis as any).document

afterEach(() => {
  clearSearchJumpHighlight()
  if (originalWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = originalWindow
  if (originalDocument === undefined) delete (globalThis as any).document
  else (globalThis as any).document = originalDocument
})

describe('search-jump subagent drawer handoff', () => {
  test('openSubagentSearchJump opens subagent panel, centers target message, and applies highlight attribute', async () => {
    const opened: string[] = []
    const scrolled: Array<{ behavior?: string; block?: string }> = []
    const attrs = new Map<string, string>()

    const fakeTarget = {
      offsetWidth: 420,
      textContent: 'Found subagent_unique_fingerprint in worker pool',
      setAttribute(name: string, value: string) { attrs.set(name, value) },
      removeAttribute(name: string) { attrs.delete(name) },
      scrollIntoView(opts: { behavior?: string; block?: string }) { scrolled.push(opts) },
    }
    const fakeContainer = {
      querySelector(selector: string) {
        return selector.includes('sub-msg-u1') ? fakeTarget : null
      },
      querySelectorAll() { return [fakeTarget] },
    }

    ;(globalThis as any).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      KlausSubagentPanel: {
        openByConversationId: async (id: string) => {
          opened.push(id)
          return true
        },
      },
    }
    ;(globalThis as any).document = {
      getElementById: (id: string) => (id === 'subagent-messages' ? fakeContainer : null),
    }

    const ok = await openSubagentSearchJump('sub-42', 'sub-msg-u1', 'subagent_unique_fingerprint')
    expect(ok).toBe(true)
    expect(opened).toEqual(['sub-42'])
    expect(scrolled).toEqual([{ behavior: 'smooth', block: 'center' }])
    expect(attrs.get('data-search-jump-highlight')).toBe('1')

    // Re-applying highlight on the same element resets and sets attribute cleanly.
    applySearchJumpHighlight(fakeTarget as unknown as HTMLElement, 'subagent_unique_fingerprint')
    expect(attrs.get('data-search-jump-highlight')).toBe('1')
  })
})
