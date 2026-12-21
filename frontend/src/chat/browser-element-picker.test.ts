import { describe, expect, test } from 'bun:test'
import {
  formatPickedBrowserElementReference,
  sanitizePickedBrowserElement,
  type PickedBrowserElement,
} from '../../../contracts/browser-element-picker'
import {
  encodeSelectedTextEnvelope,
  formatQuoteChipLabel,
  parseSelectedTextEnvelope,
  quoteSourceIconName,
} from './selected-text-envelope'
import {
  composeInlineQuotes,
  expandSelectionAcrossInlineQuotes,
  insertInlineQuotePlaceholder,
  replaceInlineTokenRange,
} from './composer/inline-quote'
import { browserElementPickerText } from '../i18n/browser-element-picker-messages'

const samplePickedElement: PickedBrowserElement = {
  url: 'https://www.docs.example.com/pricing',
  title: 'Pricing Plans',
  tagName: 'button',
  elementLabel: 'button#upgrade-pro',
  selector: 'main > section.tier-pro > button#upgrade-pro',
  domPath: 'body > main > section.tier-pro > div.actions > button#upgrade-pro',
  section: 'Pro Tier',
  role: 'button',
  accessibleName: 'Upgrade to Pro',
  textPreview: 'Upgrade to Pro — $20/mo',
  htmlPreview: '<button id="upgrade-pro" class="btn-primary" type="button">Upgrade to Pro — $20/mo</button>',
  rect: { x: 420, y: 310, width: 188, height: 42 },
  viewport: { width: 1280, height: 800 },
}

describe('built-in browser element picker reference & composer capsule', () => {
  test('formats compact web element chip label while keeping ordinary web quotes unchanged', () => {
    const plainWebLabel = formatQuoteChipLabel(
      { kind: 'web', url: 'https://www.docs.example.com/pricing', title: 'Pricing Plans', selector: 'main p' },
      'Selected paragraph',
    )
    expect(plainWebLabel).toBe('docs.example.com')

    const formatted = formatPickedBrowserElementReference(samplePickedElement, 'en')
    expect(Array.from(formatted.previewText).length).toBeLessThanOrEqual(30)
    expect(formatted.previewText).toContain(' · ')
    expect(formatted.previewText).toContain('button#')
    expect(quoteSourceIconName(formatted.source)).toBe('resource-globe')
    expect(formatted.text).toContain('Page: Pricing Plans (https://www.docs.example.com/pricing)')
    expect(formatted.text).toContain('Element: <button> (button#upgrade-pro)')
    expect(formatted.text).toContain('Selector: main > section.tier-pro > button#upgrade-pro')
    expect(formatted.text).toContain('DOM path: body > main > section.tier-pro > div.actions > button#upgrade-pro')
    expect(formatted.text).toContain('ARIA: role="button", name="Upgrade to Pro"')
    expect(formatted.text).toContain('Viewport rect: (420, 310) 188×42 in 1280×800')
    expect(formatted.text).toContain('Visible text: Upgrade to Pro — $20/mo')
    expect(formatted.text).toContain('HTML: <button id="upgrade-pro"')
  })

  test('round-trips picked element metadata and structured body through selected-text envelope', () => {
    const formatted = formatPickedBrowserElementReference(samplePickedElement, 'zh')
    const encoded = encodeSelectedTextEnvelope('请帮我把这个按钮改成圆角主色样式', [
      {
        text: formatted.text,
        source: formatted.source,
        requestOffset: 0,
      },
    ])

    expect(encoded).toContain('Source: web')
    expect(encoded).toContain('URL: https://www.docs.example.com/pricing')
    expect(encoded).toContain('Title: Pricing Plans')
    expect(encoded).toContain('Element: button#upgrade-pro')
    expect(encoded).toContain('Section: Pro Tier')
    expect(encoded).toContain('Selector: main > section.tier-pro > button#upgrade-pro')

    const parsed = parseSelectedTextEnvelope(encoded)
    expect(parsed?.message).toBe('请帮我把这个按钮改成圆角主色样式')
    expect(parsed?.selectedTextAttachments).toHaveLength(1)
    expect(parsed?.selectedTextAttachments[0]?.source).toEqual(formatted.source)
    expect(parsed?.selectedTextAttachments[0]?.text).toBe(formatted.text)
    expect(parsed?.selectedTextAttachments[0]?.requestOffset).toBe(0)
  })

  test('preserves caret-after-pill invariant and supports clean deletion when inserted into composer draft', () => {
    const sanitized = sanitizePickedBrowserElement(
      {
        tagName: 'a',
        elementLabel: 'a#nav-docs',
        selector: 'header > nav > a#nav-docs',
        domPath: 'body > header > nav > a#nav-docs',
        role: 'link',
        accessibleName: 'Documentation',
        textPreview: 'Documentation',
        htmlPreview: '<a id="nav-docs" href="/docs">Documentation</a>',
        rect: { x: 120, y: 24, width: 108, height: 28 },
      },
      { url: 'https://example.com/', title: 'Studio' },
    )
    expect(sanitized).not.toBeNull()
    const formatted = formatPickedBrowserElementReference(sanitized!)
    expect(formatted.previewText).toBe('example.com · a#nav-docs')

    // Insert inline quote placeholder into an in-progress draft at the cursor position
    const initialDraft = '检查一下 '
    const cursor = initialDraft.length
    const expanded = expandSelectionAcrossInlineQuotes(cursor, cursor, [])
    const placeholder = '\uFFFC'
    const inserted = insertInlineQuotePlaceholder(initialDraft, expanded.start, expanded.end, placeholder)

    // Caret MUST land immediately after the inserted inline capsule (`caret-after-pill` invariant)
    expect(inserted.caret).toBe(inserted.range.end)
    expect(inserted.value.slice(0, inserted.range.start)).toBe('检查一下 ')
    expect(inserted.value.slice(inserted.range.start, inserted.range.end)).toBe(placeholder)

    const token = {
      text: formatted.text,
      source: formatted.source,
      previewText: formatted.previewText,
      range: inserted.range,
    }
    const afterTyping = `${inserted.value.slice(0, inserted.caret)} 的间距和悬停颜色`
    const composed = composeInlineQuotes(afterTyping, [token])
    expect(composed.text).toBe('检查一下  的间距和悬停颜色')
    expect(composed.quotes).toHaveLength(1)
    expect(composed.quotes[0]?.requestOffset).toBe('检查一下 '.length)

    // Replacing/deleting the capsule range removes the token cleanly
    const deleted = replaceInlineTokenRange(inserted.range.start, inserted.range.end, 0, [token])
    expect(deleted.removed).toHaveLength(1)
    expect(deleted.tokens).toHaveLength(0)
  })

  test('provides bilingual EN/ZH element picker copy outside messages.ts', () => {
    expect(browserElementPickerText('element_picker_toolbar_aria', undefined, 'en')).toBe('Pick page element')
    expect(browserElementPickerText('element_picker_toolbar_aria', undefined, 'zh')).toBe('拾取页面元素')
    expect(browserElementPickerText('element_picker_active_aria', undefined, 'zh')).toBe('退出元素拾取（Esc）')
    expect(
      browserElementPickerText('element_picker_inserted_toast', { label: 'example.com · button#cta' }, 'zh'),
    ).toBe('已引用 example.com · button#cta 到聊天输入框')
  })
})
