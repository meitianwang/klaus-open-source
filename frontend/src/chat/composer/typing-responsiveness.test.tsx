import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { composerDocumentFromText, restoreComposerDocument, serializeComposerDocument, snapshotComposerDocument } from './document-model'
import { projectComposerDocument } from './document-projection'
import { hasComposerDraftContent } from './slash-draft'
import { ActivityDisclosure } from '../transcript/activity-disclosure'

const CHAT_TS = readFileSync(new URL('../chat.ts', import.meta.url), 'utf8')

describe('composer document projection and serialization caching', () => {
  test('reuses projection, snapshot, and serialization results for an unchanged document while isolating token arrays', () => {
    const token = {
      start: 6,
      end: 17,
      value: '@src/app.ts',
      data: { kind: 'file', path: 'src/app.ts' },
    }
    const doc = composerDocumentFromText('Check @src/app.ts please', [token])

    const firstProjection = projectComposerDocument(doc)
    firstProjection.tokens.push({ start: 0, end: 1, value: 'x' })
    const secondProjection = projectComposerDocument(doc)
    expect(secondProjection.text).toBe('Check @src/app.ts please')
    expect(secondProjection.tokens).toHaveLength(1)
    expect(secondProjection.documentPosition).toBe(firstProjection.documentPosition)
    expect(secondProjection.textOffset).toBe(firstProjection.textOffset)

    const firstSerialized = serializeComposerDocument(doc)
    firstSerialized.tokens.pop()
    const secondSerialized = serializeComposerDocument(doc)
    expect(secondSerialized.text).toBe('Check @src/app.ts please')
    expect(secondSerialized.tokens).toHaveLength(1)

    const snapshot = snapshotComposerDocument(doc)
    expect(restoreComposerDocument(snapshot)?.eq(doc)).toBe(true)
  })

  test('hasComposerDraftContent short-circuits on non-empty text without parsing document JSON', () => {
    const invalidSnapshot = { version: 1 as const, content: { type: 'invalid_node' } }
    expect(hasComposerDraftContent({
      text: 'typing in progress',
      slashCommand: null,
      references: [],
      document: invalidSnapshot,
    })).toBe(true)
  })
})

describe('progressive activity disclosure mounting', () => {
  test('renders persistent sections immediately and slices large collapsed-to-open disclosures', () => {
    const sections = Array.from({ length: 80 }, (_, index) => ({
      key: `item-${index}`,
      persistent: index === 79,
      content: <span>{`row-${index}`}</span>,
    }))
    const closedMarkup = renderToStaticMarkup(
      <ActivityDisclosure variant="turn" open={false} onToggle={() => {}} label="80 steps" sections={sections} />,
    )
    expect(closedMarkup).toContain('row-79')
    expect(closedMarkup).not.toContain('row-0')

    const initialOpenMarkup = renderToStaticMarkup(
      <ActivityDisclosure variant="turn" open={true} onToggle={() => {}} label="80 steps" sections={sections} />,
    )
    expect(initialOpenMarkup).toContain('row-0')
    expect(initialOpenMarkup).toContain('row-78')
    expect(initialOpenMarkup).toContain('row-79')
  })
})

describe('composer and streaming main-thread guards in chat.ts', () => {
  test('does not recompute send button state on every raw streaming activity packet', () => {
    const start = CHAT_TS.indexOf('} else if (isRunActivityEvent(event)) {')
    expect(start).toBeGreaterThan(-1)
    const activity = CHAT_TS.slice(start, CHAT_TS.indexOf('\n    }', start))
    expect(activity).toMatch(/if \(continuingSessions\.delete\(event\.sessionId\)\) \{\s*if \(typeof syncGoalContinueSession === 'function'\) syncGoalContinueSession\(event\.sessionId\)\s*updateSendBtn\(\)\s*\}/)
    expect(activity.match(/updateSendBtn\(\)/g)).toHaveLength(1)
    expect(CHAT_TS).not.toContain('continuingSessions.delete(event.sessionId)\n      updateSendBtn()')
  })

  test('reads serialized text directly for composedInputText and avoids contenteditable height collapse', () => {
    expect(CHAT_TS).toContain("if (mainComposerControl) return String(mainComposerControl.serializeSubmission().text || '')")
    const mainResize = CHAT_TS.slice(CHAT_TS.indexOf('function autoResize() {'))
    expect(mainResize.slice(0, mainResize.indexOf('\n}'))).toContain("inputEl.tagName === 'TEXTAREA'")
    const sideResize = CHAT_TS.slice(CHAT_TS.indexOf('function sideAutoResize() {'))
    expect(sideResize.slice(0, sideResize.indexOf('\n  }'))).toContain("sideInput.tagName === 'TEXTAREA'")
  })

  test('skips non-essential composer work during active IME composition and debounces storage writes', () => {
    const inputHandler = CHAT_TS.slice(
      CHAT_TS.indexOf("inputEl.addEventListener('input', async (rawEvent: Event) => {"),
      CHAT_TS.indexOf("inputEl.addEventListener('scroll', syncComposerTokenScroll)"),
    )
    expect(inputHandler).toContain('if (!composing) {')
    expect(inputHandler).toContain('persistComposerDraft({ debounceStorage: true })')
    expect(CHAT_TS).toContain("inputEl.addEventListener('blur', () => {\n  flushPendingDraftPersistence()")
  })
})
