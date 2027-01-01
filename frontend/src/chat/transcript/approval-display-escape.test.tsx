import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Window as HappyWindow } from 'happy-dom'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { flushSync } from 'react-dom'
import {
  escapeApprovalJsonControls,
  extractRawApprovalCopyTarget,
  formatApprovalDisplayText,
  formatApprovalJsonPreview,
  stripNotificationLabel,
  valueContainsApprovalHazards,
} from '../../../../contracts/approval-display-escape'
import vectorSuite from '../../../../contracts/vectors/approval-display-escape-vectors.json'
import { I18N } from '../../i18n/messages'
import { updateFriendsRuntime } from '../../pages/friends/runtime-state'

let previousWindow: unknown
let previousDocument: unknown
let previousNavigator: unknown
let happyWin: HappyWindow
let copiedTexts: string[] = []
let PermissionCard: typeof import('./approval-cards')['PermissionCard']
let primaryToolTarget: typeof import('./factories')['primaryToolTarget']

beforeAll(async () => {
  previousWindow = (globalThis as any).window
  previousDocument = (globalThis as any).document
  previousNavigator = (globalThis as any).navigator

  happyWin = new HappyWindow()
  const win = happyWin as any
  win.currentLang = 'en'
  win.tt = (key: string) => {
    const lang: 'en' | 'zh' = win.currentLang === 'zh' ? 'zh' : 'en'
    return (I18N[lang] as Record<string, string>)[key] ?? key
  }
  win.klaus = {
    media: { url: (p: string) => p },
    clipboard: {
      writeText: async (text: string) => {
        copiedTexts.push(text)
      },
    },
    permission: { respond: async () => true },
    friends: { resolveAccessRequest: async () => true },
  }

  ;(globalThis as any).window = win
  ;(globalThis as any).document = win.document
  ;(globalThis as any).navigator = win.navigator

  ;({ PermissionCard } = await import('./approval-cards'))
  ;({ primaryToolTarget } = await import('./factories'))
})

afterAll(() => {
  updateFriendsRuntime(null)
  ;(globalThis as any).window = previousWindow
  ;(globalThis as any).document = previousDocument
  ;(globalThis as any).navigator = previousNavigator
})

describe('shared approval display escape vectors', () => {
  test('engine fixture copy stays byte-identical to the desktop contract vector', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const desktopPath = resolve(here, '../../../../contracts/vectors/approval-display-escape-vectors.json')
    const engineFixturePath = resolve(
      here,
      '../../../../engine/klaus-agent-rust/crates/cli/tests/fixtures/approval-display-escape-vectors.json',
    )
    if (existsSync(engineFixturePath)) {
      expect(readFileSync(engineFixturePath, 'utf8')).toBe(readFileSync(desktopPath, 'utf8'))
    }
  })

  test('every shared case matches multiline, single-line, JSON preview, and notification label semantics', () => {
    for (const c of vectorSuite.cases) {
      const multiline = formatApprovalDisplayText(c.input)
      expect(multiline.text).toBe(c.visibleMultiline)
      expect(multiline.escaped).toBe(c.escaped)

      const singleLine = formatApprovalDisplayText(c.input, { singleLine: true })
      expect(singleLine.text).toBe(c.visibleSingleLine)
      expect(singleLine.escaped).toBe(c.escaped)

      const jsonEncoded = escapeApprovalJsonControls(JSON.stringify(c.input))
      expect(jsonEncoded.text).toBe(c.jsonEncoded)
      expect(valueContainsApprovalHazards(c.input)).toBe(c.escaped)

      const notif = stripNotificationLabel(c.input)
      expect(notif).toBe(c.notificationLabel)
    }
  })

  test('shared approval card vectors preserve raw primaryToolTarget, raw copy value, and escaped display text', () => {
    for (const card of vectorSuite.approvalCards) {
      const args = { command: card.command }
      const rawTarget = primaryToolTarget(card.toolName, args)
      expect(args.command).toBe(card.rawCommandPreserved)
      expect(rawTarget).toBe(card.desktopPrimaryTargetRaw)
      expect(extractRawApprovalCopyTarget(args, rawTarget)).toBe(card.copyValue)
      expect(formatApprovalDisplayText(rawTarget).text).toBe(card.desktopTargetDisplay)
      expect(formatApprovalDisplayText(card.command, { singleLine: true }).text).toBe(card.mobileSummaryDisplay)
      expect(formatApprovalDisplayText(card.message).text).toBe(card.messageDisplay)
      expect(valueContainsApprovalHazards(args) || formatApprovalDisplayText(card.message).escaped).toBe(card.escaped)
    }
  })
})

describe('PermissionCard visible escaping and raw copy invariants', () => {
  test('reveals CR/ESC/backspace/bidi/zero-width spoofing while copying the exact raw command', async () => {
    copiedTexts = []
    const rawCommand = 'rm -rf /tmp/staging # \rls -la\x1b[31m\x08\u202etxt.sh\u200b'
    const req = {
      requestId: 'req-spoof-1',
      toolName: 'bash\x1b[2J',
      message: 'Allow command:\nrm -rf /tmp/staging # \rls -la',
      toolInput: { command: rawCommand },
    }
    ;(window as any).currentLang = 'zh'
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      flushSync(() => {
        root.render(<PermissionCard req={req} startedAt={1_000} resolved={null} sessionId="s-1" />)
      })
      const text = container.textContent || ''
      expect(text).toContain('bash\\x1b[2J')
      expect(text).toContain('$ rm -rf /tmp/staging # \\rls -la\\x1b[31m\\x08\\u202etxt.sh\\u200b')
      expect(text).toContain(I18N.zh.permission_escaped_chars_notice)
      expect(text).not.toContain('\x1b')
      expect(text).not.toContain('\r')
      expect(text).not.toContain('\u202e')
      expect(text).not.toContain('\u200b')
      // Raw input object is never mutated.
      expect(req.toolInput.command).toBe(rawCommand)

      const copyBtn = container.querySelector<HTMLButtonElement>('button[data-permission-copy="target"]')
      expect(copyBtn).not.toBeNull()
      copyBtn!.click()
      await Promise.resolve()
      expect(copiedTexts).toEqual([rawCommand])
    } finally {
      flushSync(() => root.unmount())
      container.remove()
    }
  })

  test('escapes non-C0 spoofing characters inside multi-field JSON input previews and copies raw JSON', async () => {
    copiedTexts = []
    const req = {
      requestId: 'req-multi-1',
      toolName: 'write',
      message: 'Allow file write?',
      toolInput: {
        path: '/tmp/report_\u202etxt.sh',
        content: 'payload\u007f\u009b2J\u200b\ufeff',
      },
    }
    ;(window as any).currentLang = 'en'
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      flushSync(() => {
        root.render(<PermissionCard req={req} startedAt={1_000} resolved={null} sessionId="s-1" />)
      })
      const pre = container.querySelector('pre')
      expect(pre).not.toBeNull()
      expect(pre!.textContent).toContain('\\u202etxt.sh')
      expect(pre!.textContent).toContain('\\u007f\\u009b2J\\u200b\\ufeff')
      expect(container.querySelector('[data-permission-escape-notice="true"]')).not.toBeNull()

      const copyInputBtn = container.querySelector<HTMLButtonElement>('button[data-permission-copy="input"]')
      expect(copyInputBtn).not.toBeNull()
      copyInputBtn!.click()
      await Promise.resolve()
      expect(copiedTexts).toEqual([JSON.stringify(req.toolInput, null, 2)])
    } finally {
      flushSync(() => root.unmount())
      container.remove()
    }
  })

  test('does not escape or warn on normal Chinese, newlines, or valid ZWJ emoji combinations', () => {
    ;(window as any).currentLang = 'zh'
    const html = renderToStaticMarkup(
      <PermissionCard
        req={{
          requestId: 'req-benign-1',
          toolName: 'bash',
          message: '确认执行构建检查？\n工作目录：/Users/alice/project',
          toolInput: { command: "echo '团队 👨‍👩‍👧‍👦 工程师 👩‍💻 👩🏽‍💻 🏳️‍🌈 ❤️‍🔥'\nls -la" },
        }}
        startedAt={1_000}
        resolved={null}
        sessionId="s-1"
      />,
    )
    expect(html).toContain('👨‍👩‍👧‍👦')
    expect(html).toContain('👩‍💻')
    expect(html).toContain('👩🏽‍💻')
    expect(html).toContain('🏳️‍🌈')
    expect(html).toContain('❤️‍🔥')
    expect(html).not.toContain('\\u200d')
    expect(html).not.toContain('data-permission-escape-notice')
  })

  test('escapes spoofing characters on FriendMessageApprovalCard and FriendAccessCard', () => {
    ;(window as any).currentLang = 'en'
    const friendMsgHtml = renderToStaticMarkup(
      <PermissionCard
        req={{
          requestId: 'req-friend-msg-1',
          toolName: 'reply_to_friend',
          toolInput: { friendId: 'f-1', friendName: 'Alice\u202eAdmin', prompt: 'Hello\rOverwrite' },
        }}
        startedAt={1_000}
        resolved={null}
        sessionId="s-1"
      />,
    )
    expect(friendMsgHtml).toContain('Alice\\u202eAdmin')
    expect(friendMsgHtml).not.toContain('\u202e')
    expect(friendMsgHtml).toContain('data-permission-escape-notice="true"')

    const friendAccessHtml = renderToStaticMarkup(
      <PermissionCard
        req={{
          requestId: 'req-friend-dir-1',
          toolName: 'request_directory_access',
          toolInput: { path: '/Users/alice/docs_\u202etxt', access: 'write', reason: 'Sync\x1b[2Jfiles' },
        }}
        startedAt={1_000}
        resolved={null}
        sessionId="s-1"
      />,
    )
    expect(friendAccessHtml).toContain('/Users/alice/docs_\\u202etxt')
    expect(friendAccessHtml).toContain('Sync\\x1b[2Jfiles')
    expect(friendAccessHtml).toContain('data-permission-escape-notice="true"')

    expect(formatApprovalJsonPreview('a'.repeat(499) + '😀', 500).text.length).toBe(499)
  })
})
