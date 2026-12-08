import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { I18N } from './messages'

const __dirname = dirname(fileURLToPath(import.meta.url))
const frontendSrc = resolve(__dirname, '..')

function collectSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...collectSourceFiles(full))
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.test.ts') && !name.endsWith('.test.tsx')) out.push(full)
  }
  return out
}

describe('sidebar and chat i18n key coverage', () => {
  test('every static tt/tGlobal/sidebarLabel key in chat.ts and chat/sidebar exists in both en and zh dictionaries', () => {
    const enKeys = new Set(Object.keys(I18N.en))
    const zhKeys = new Set(Object.keys(I18N.zh))

    expect([...enKeys].filter(k => !zhKeys.has(k))).toEqual([])
    expect([...zhKeys].filter(k => !enKeys.has(k))).toEqual([])

    const files = [
      join(frontendSrc, 'chat/chat.ts'),
      ...collectSourceFiles(join(frontendSrc, 'chat/sidebar')),
    ]

    // Match literal string arguments such as tt('key'), excluding dynamic prefix concatenation like tt('settings_ch_' + ch).
    const callRe = /\b(?:tt|tGlobal|sidebarLabel)\(\s*(['"])([a-zA-Z0-9_]+)\1(?!\s*\+)/g
    const missing: Array<{ file: string; key: string; en: boolean; zh: boolean }> = []

    for (const file of files) {
      const src = readFileSync(file, 'utf8')
      let match: RegExpExecArray | null
      while ((match = callRe.exec(src)) !== null) {
        const key = match[2]!
        const hasEn = enKeys.has(key) && I18N.en[key] !== key && I18N.en[key]!.trim().length > 0
        const hasZh = zhKeys.has(key) && I18N.zh[key] !== key && I18N.zh[key]!.trim().length > 0
        if (!hasEn || !hasZh) {
          missing.push({ file, key, en: hasEn, zh: hasZh })
        }
      }
    }

    expect(missing).toEqual([])
  })
})
