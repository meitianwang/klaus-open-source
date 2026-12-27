import { describe, expect, test } from 'bun:test'
import vectors from '../../../../contracts/vectors/created-thread-directive-vectors.json'
import {
  extractAuthoritativeThreadRef,
  parseCreatedThreadDirective,
  reconcileCreatedThreadDirectiveIds,
  CREATED_THREAD_HOST_ID_ATTRIBUTE,
  CREATED_THREAD_ID_ATTRIBUTE,
  CREATED_THREAD_PREFIX,
} from '../../../../contracts/created-thread-directive'

type JsonObject = Record<string, unknown>
const cases = (key: 'accepts' | 'rejects' | 'markdownStructure'): JsonObject[] => vectors[key] as JsonObject[]

describe('the ::created-thread directive contract', () => {
  for (const vector of cases('accepts')) {
    test(`accepts: ${vector.name}`, () => {
      const directive = parseCreatedThreadDirective(String(vector.line))
      expect(directive).not.toBe(null)
      expect(directive?.threadId).toBe(vector.expectedThreadId)
      expect(directive?.hostId).toBe(vector.expectedHostId as string | undefined)
      // The matched text is the trimmed line, so the renderer consumes exactly
      // what it recognized and leaves nothing half-parsed behind.
      expect(directive?.matched).toBe(String(vector.line).trim())
    })
  }

  for (const vector of cases('rejects')) {
    test(`rejects: ${vector.name}`, () => {
      // The over-long cases carry placeholders so the committed vectors stay
      // readable; expand them to real values past their bounds.
      const line = vector.name === 'an over-long id past the 512 bound'
        ? `::created-thread{threadId="${'a'.repeat(513)}"}`
        : vector.name === 'an over-long hostId past the 128 bound'
          ? `::created-thread{threadId="thread-b" hostId="${'h'.repeat(129)}"}`
          : String(vector.line)
      expect(parseCreatedThreadDirective(line)).toBe(null)
    })
  }

  test('an id of exactly 512 characters parses and 513 does not', () => {
    const at = `::created-thread{threadId="${'a'.repeat(512)}"}`
    const over = `::created-thread{threadId="${'a'.repeat(513)}"}`
    expect(parseCreatedThreadDirective(at)?.threadId).toHaveLength(512)
    expect(parseCreatedThreadDirective(over)).toBe(null)
  })

  test('a hostId of exactly 128 characters parses and 129 does not', () => {
    const at = `::created-thread{threadId="thread-b" hostId="${'h'.repeat(128)}"}`
    const over = `::created-thread{threadId="thread-b" hostId="${'h'.repeat(129)}"}`
    expect(parseCreatedThreadDirective(at)?.hostId).toHaveLength(128)
    expect(parseCreatedThreadDirective(over)).toBe(null)
  })

  test('a non-string input is refused rather than thrown on', () => {
    // The argument is model-authored text routed through textContent, which is
    // always a string, but the guard keeps a future caller from crashing.
    expect(parseCreatedThreadDirective(undefined as unknown as string)).toBe(null)
    expect(parseCreatedThreadDirective(null as unknown as string)).toBe(null)
    expect(parseCreatedThreadDirective(42 as unknown as string)).toBe(null)
  })

  test('the exported constants describe the syntax the parser accepts', () => {
    expect(CREATED_THREAD_PREFIX).toBe('::created-thread')
    expect(CREATED_THREAD_ID_ATTRIBUTE).toBe('threadId')
    expect(CREATED_THREAD_HOST_ID_ATTRIBUTE).toBe('hostId')
    expect(parseCreatedThreadDirective(`${CREATED_THREAD_PREFIX}{${CREATED_THREAD_ID_ATTRIBUTE}="x"}`)?.threadId).toBe('x')
    expect(parseCreatedThreadDirective(`${CREATED_THREAD_PREFIX}{${CREATED_THREAD_ID_ATTRIBUTE}="x" ${CREATED_THREAD_HOST_ID_ATTRIBUTE}="host-1"}`)?.hostId).toBe('host-1')
  })
})

/**
 * What the DOM hands the card pass.
 *
 * Two transforms, because the renderer reads `textContent` and not `innerHTML`:
 * `marked` HTML-escapes the directive's quotes into `&quot;`, which `textContent`
 * decodes back, and highlight.js wraps tokens in `<span>` elements, which
 * `textContent` concatenates without any markup. Emulating only the first would
 * test a string the real code path never sees — a fenced directive would look
 * absent here while the renderer still reads it as text.
 */
function textContentOf(fragment: string): string {
  return fragment
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function parseDirectiveParagraph(paragraph: string) {
  const lines = paragraph.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  if (lines.length === 0) return null
  const directives = lines.map(line => parseCreatedThreadDirective(line))
  if (directives.some(directive => directive === null)) return null
  return directives.map(directive => directive!)
}

describe('the renderer only ever sees standalone directives as a directive paragraph', () => {
  // These vectors assert the markdown structure the card pass relies on. It
  // replaces `<p>` elements whose lines are all valid directives, so a
  // directive inside a fence or an inline code span can never become a card:
  // marked puts those inside `<pre><code>` / `<code>`, and the pass queries `p`
  // only. Rendering here is DOM-free (marked emits a string), so no jsdom needed.
  for (const vector of cases('markdownStructure')) {
    test(`markdown: ${vector.name}`, async () => {
      ;(globalThis as Record<string, unknown>).window = { addEventListener: () => {}, currentLang: 'en', currentSessionId: 'probe' }
      const { renderMarkdownHtml } = await import('../markdown')
      const html = renderMarkdownHtml(String(vector.source))
      const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(match => textContentOf(match[1]).trim())
      const codes = [...html.matchAll(/<code[^>]*>([\s\S]*?)<\/code>/g)].map(match => textContentOf(match[1]).trim())
      const parsed = paragraphs.flatMap(paragraph => parseDirectiveParagraph(paragraph) ?? [])

      if (vector.expectOwnParagraph === true) {
        const expected = vector.expectedDirectives as Array<{ threadId: string; hostId?: string }> | undefined
        if (expected) {
          expect(parsed.map(d => ({ threadId: d.threadId, ...(d.hostId ? { hostId: d.hostId } : {}) }))).toEqual(expected)
        } else {
          expect(parsed.length).toBeGreaterThan(0)
        }
      } else {
        // No paragraph is composed of standalone directives, so the pass leaves the text alone.
        expect(parsed).toEqual([])
      }
      if (vector.expectInsideCode === true) {
        expect(codes.some(code => code.includes('::created-thread'))).toBe(true)
      }
    })
  }
})

describe('same-turn authoritative ::created-thread UUID reconciliation', () => {
  const realId = 'c3f1c9aa-548a-462b-8872-9be4afbc9c9f'
  const typo2Chars = 'c3f1c9aa-548a-462b-8872-9be4afbc9d8f'
  const unrelatedId = '11111111-2222-4333-8444-555555555555'

  test('extractAuthoritativeThreadRef handles create_thread, send_message_to_thread, fork_thread, indirect wrappers, and rejects errors', () => {
    expect(extractAuthoritativeThreadRef('create_thread', JSON.stringify({ ok: true, threadId: realId, hostId: 'local' }))).toEqual({
      threadId: realId,
      toolName: 'create_thread',
    })
    expect(extractAuthoritativeThreadRef(
      'threads__create_thread',
      { content: JSON.stringify({ ok: true, threadId: realId, hostId: 'remote-mac' }) },
    )).toEqual({
      threadId: realId,
      hostId: 'remote-mac',
      toolName: 'create_thread',
    })
    expect(extractAuthoritativeThreadRef(
      'call_mcp_tool',
      JSON.stringify({ ok: true, threadId: realId }),
      { name: 'send_message_to_thread', arguments: { hostId: 'win-box', threadId: realId } },
    )).toEqual({
      threadId: realId,
      hostId: 'win-box',
      toolName: 'send_message_to_thread',
    })
    expect(extractAuthoritativeThreadRef('fork_thread', { threadId: realId })).toEqual({
      threadId: realId,
      toolName: 'fork_thread',
    })
    expect(extractAuthoritativeThreadRef('create_thread', { isError: true, threadId: realId })).toBe(null)
    expect(extractAuthoritativeThreadRef('send_message_to_thread', { ok: true, threadId: realId, delivered: 'removed' })).toBe(null)
    expect(extractAuthoritativeThreadRef('read', { threadId: realId })).toBe(null)
  })

  test('corrects a 2-character UUID typo and fills missing remote hostId', () => {
    const input = `Dispatched the worker.\n\n::created-thread{threadId="${typo2Chars}"}`
    const reconciled = reconcileCreatedThreadDirectiveIds(input, [
      { threadId: realId, hostId: 'remote-box', toolName: 'create_thread' },
    ])
    expect(reconciled).toBe(`Dispatched the worker.\n\n::created-thread{threadId="${realId}" hostId="remote-box"}`)
  })

  test('fills missing remote hostId on exact match and repairs truncated/placeholder IDs when a single thread was created', () => {
    expect(reconcileCreatedThreadDirectiveIds(
      `::created-thread{threadId="${realId}"}`,
      [{ threadId: realId, hostId: 'remote-box', toolName: 'create_thread' }],
    )).toBe(`::created-thread{threadId="${realId}" hostId="remote-box"}`)

    expect(reconcileCreatedThreadDirectiveIds(
      '::created-thread{threadId="c3f1c9aa-548a"}',
      [{ threadId: realId, toolName: 'create_thread' }],
    )).toBe(`::created-thread{threadId="${realId}"}`)

    expect(reconcileCreatedThreadDirectiveIds(
      '::created-thread{threadId="<threadId>"}',
      [{ threadId: realId, toolName: 'create_thread' }],
    )).toBe(`::created-thread{threadId="${realId}"}`)
  })

  test('never rewrites unrelated valid thread references, ambiguous ties, or fenced code blocks', () => {
    const unrelated = `See earlier chat:\n\n::created-thread{threadId="${unrelatedId}"}`
    expect(reconcileCreatedThreadDirectiveIds(unrelated, [
      { threadId: realId, toolName: 'create_thread' },
    ])).toBe(unrelated)

    // Equidistant candidates must stay untouched rather than guessing.
    const ambiguous = '::created-thread{threadId="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee0"}'
    expect(reconcileCreatedThreadDirectiveIds(ambiguous, [
      { threadId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1', toolName: 'create_thread' },
      { threadId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee2', toolName: 'create_thread' },
    ])).toBe(ambiguous)

    // Fenced code blocks are untouched while standalone lines outside fences are fixed.
    const mixed = [
      '```text',
      `::created-thread{threadId="${typo2Chars}"}`,
      '```',
      '',
      `::created-thread{threadId="${typo2Chars}"}`,
    ].join('\n')
    expect(reconcileCreatedThreadDirectiveIds(mixed, [
      { threadId: realId, toolName: 'create_thread' },
    ])).toBe([
      '```text',
      `::created-thread{threadId="${typo2Chars}"}`,
      '```',
      '',
      `::created-thread{threadId="${realId}"}`,
    ].join('\n'))
  })

  test('unitsFromMessages reconciles same-turn typos without touching unrelated turns', async () => {
    const { unitsFromMessages } = await import('./TranscriptView')
    const units = unitsFromMessages([
      {
        role: 'user',
        turnId: 'turn-1',
        text: 'Start a worker',
      },
      {
        role: 'assistant',
        turnId: 'turn-1',
        contentBlocks: [
          {
            type: 'tool_use',
            id: 'call-1',
            name: 'create_thread',
            input: { prompt: 'work' },
            __result: {
              content: JSON.stringify({ ok: true, threadId: realId, hostId: 'local' }),
            },
          },
          {
            type: 'text',
            text: `Done!\n\n::created-thread{threadId="${typo2Chars}"}`,
          },
        ],
      },
      {
        role: 'user',
        turnId: 'turn-2',
        text: 'Link old thread',
      },
      {
        role: 'assistant',
        turnId: 'turn-2',
        text: `::created-thread{threadId="${unrelatedId}"}`,
      },
    ])
    const assistantTexts = units
      .filter(unit => unit.type === 'text' && unit.msg?.role === 'assistant')
      .map(unit => unit.segment?.text)
    expect(assistantTexts).toEqual([
      `Done!\n\n::created-thread{threadId="${realId}"}`,
      `::created-thread{threadId="${unrelatedId}"}`,
    ])
  })
})
