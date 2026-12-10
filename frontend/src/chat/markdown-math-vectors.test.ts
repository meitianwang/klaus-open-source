import { describe, expect, test } from 'bun:test'
import vectors from '../../../contracts/vectors/mobile-markdown-math-vectors.json'
import { buildPipeline } from './markdown'
import { matchStandaloneBlockMath, scanMarkdownMathSpans } from './markdown-math'

function collectPipelineFormulas(tokens: any[]): Array<{ value: string; display: boolean }> {
  const formulas: Array<{ value: string; display: boolean }> = []
  const visit = (items: any[]) => {
    for (const token of items ?? []) {
      if (token.type === 'blockMath') formulas.push({ value: token.text, display: true })
      else if (token.type === 'inlineMath') formulas.push({ value: token.text, display: Boolean(token.display) })
      if (Array.isArray(token.tokens)) visit(token.tokens)
      if (Array.isArray(token.items)) visit(token.items)
    }
  }
  visit(tokens)
  return formulas
}

describe('committed cross-platform Markdown math vectors', () => {
  test('scanner matches every inline and block contract vector identically', () => {
    for (const row of vectors.inline) {
      const actual = scanMarkdownMathSpans(row.text).map(span => ({ value: span.value, display: span.display }))
      expect(actual).toEqual(row.expected)
    }
    for (const row of vectors.block) {
      const matched = matchStandaloneBlockMath(row.text)
      const actual = matched && matched.raw.length === row.text.length ? matched.value : null
      expect(actual).toBe(row.expected)
    }
  })

  test('chat Markdown pipeline renders inline, bracket, and container math without lexical false positives', () => {
    const pipeline = buildPipeline('math-contract')
    for (const row of vectors.inline) {
      // Wrap single-line vectors in prose so document-root block tokenization does not normalize standalone CRLF blocks.
      const wrapped = row.text.includes('\r') ? `Prose: ${row.text}` : row.text
      const actual = collectPipelineFormulas(pipeline.lex(wrapped) as any[])
      expect(actual).toEqual(row.expected)
    }
    for (const row of vectors.block) {
      const tokens = (pipeline.lex(row.text) as any[]).filter(token => token.type !== 'space')
      const actual = tokens.length === 1 && tokens[0].type === 'blockMath' ? tokens[0].text : null
      expect(actual).toBe(row.expected)
    }
  })

  test('fixes mid-line inline display math, trailing spaces, escaped dollars, and ordered-list lazy multiline blocks', () => {
    const render = buildPipeline('math-regressions')

    const midLine = render('式 (8) 简写为 $$E = mc^2$$。')
    expect(midLine).not.toContain('<br>')
    expect(midLine).toContain('katex-display')

    const trailingSpaces = render('$$\n\\boxed{(i\\gamma^\\mu\\partial_\\mu - m)\\psi = 0} \\tag{8}\n$$   \t\n')
    expect(trailingSpaces).toContain('katex-display')
    expect(trailingSpaces).toContain('class="tag"')

    const escapedDollar = render('价格为 $\\text{\\$5}$ 而非 $5 或 $7。')
    expect(escapedDollar).toContain('class="katex"')
    expect(escapedDollar).toContain('而非 $5 或 $7')

    const orderedListMultiline = render('1. 自由粒子解：\n  $$\n  \\psi(x) = u(p)e^{-ip\\cdot x}\n  $$\n2. 括号块：\n  \\[\n  p_\\mu p^\\mu = m^2 c^2\n  \\]')
    expect((orderedListMultiline.match(/katex-display/g) ?? []).length).toBe(2)

    const noBlankLineAfterColon = render('代入克莱因-戈尔登算符可得：\n\\[\n(\\Box + m^2)\\psi = 0\n\\]')
    expect(noBlankLineAfterColon).toContain('katex-display')
  })
})
