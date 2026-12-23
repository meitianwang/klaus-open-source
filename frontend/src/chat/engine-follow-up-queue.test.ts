import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { encodeDelegationEnvelope } from '../../../contracts/thread-delegation'

const baseLabels: Record<string, string> = {
  follow_up_send_now: 'Steer',
  follow_up_send_now_tooltip: 'Submit without interrupting the model',
  follow_up_delete: 'Delete',
  follow_up_more: 'Queued message actions',
  follow_up_summary_selections_one: '{count} selection',
  follow_up_summary_selections: '{count} selections',
}

const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
const previousWindow = (globalThis as Record<string, unknown>).window
const stubWindow = {
  currentLang: 'zh',
  tt: (key: string) => baseLabels[key] ?? key,
  addEventListener: () => {},
}

;(globalThis as Record<string, unknown>).window = stubWindow

const {
  collapseQueuePreviewLine,
  engineFollowUpRows,
  formatBotWakeupQueueSummary,
  MAX_QUEUE_PREVIEW_CHARS,
} = await import('./engine-follow-up-queue')
const { queuedRowContent } = await import('./composer/queue-row-content')
const { QueueRow } = await import('./composer/follow-up-queue')
const { renderQueuePreviewMarkdownHtml } = await import('./composer/queue-message-preview')
type FollowUpRow = import('./composer/follow-up-queue').FollowUpRow
type FollowUpQueueHandlers = import('./composer/follow-up-queue').FollowUpQueueHandlers
type RowDrag = import('./composer/follow-up-queue').RowDrag

if (hadWindow) {
  ;(globalThis as Record<string, unknown>).window = previousWindow
} else {
  delete (globalThis as Record<string, unknown>).window
}

let savedSuiteWindow: unknown
let suiteHadWindow = false

beforeAll(() => {
  suiteHadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
  savedSuiteWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = stubWindow
  stubWindow.currentLang = 'zh'
})

afterAll(() => {
  if (suiteHadWindow) {
    ;(globalThis as Record<string, unknown>).window = savedSuiteWindow
  } else {
    delete (globalThis as Record<string, unknown>).window
  }
})

function setLocale(lang: 'zh' | 'en'): void {
  stubWindow.currentLang = lang
}

afterEach(() => {
  setLocale('zh')
})

const SIX_ROW_TABLE_REPORT = [
  '任务「只读规划 relay.example.com 免费直连拆分与平滑切换方案」已完成本轮处理：',
  '',
  '**阶段 3 已于 `16:56:49 CST` 开启并正常运行，`0` 异常。**',
  '',
  '---',
  '',
  '### 一、备份与数据库更新核验',
  '',
  '| 项目 | 实测结果 |',
  '|---|---|',
  '| 备份文件路径 | `/var/backups/edge-20261221/client_config.endpoints.pre-stage3.json` |',
  '| 权限与大小 | `600 root:root`，`44` 字节 |',
  '| SHA-256 | `a698a794b0d89913d2d110a981c3a0927478a34ba3880b53167f334cd525c50b` |',
  '| 数据库键名 | `gatewayUrl,relayUrl` |',
  '| 公网状态码 | `HTTP/1.1 200 OK` |',
  '| 错误日志计数 | `0` 条异常 |',
  '',
  '---',
  '',
  '### 二、公网接口与服务未重启证明',
  '- 公网 `GET https://api.example.com/client/config`：状态码 `200 OK`',
  '',
  '---',
  '',
  '### 三、短窗日志观察',
  '- `/var/log/nginx/relay.access.log`：新增 `0` 行异常',
].join('\n')

function idleDrag(): RowDrag {
  return { dragId: null, overId: null, begin: () => {}, move: () => {}, end: () => {}, cancel: () => {} }
}

function inertHandlers(): FollowUpQueueHandlers {
  return { onResume() {}, onDeliver() {}, onEdit() {}, onDelete() {}, onReorder() {}, onOpenInSideChat() {}, onToggleQueueing() {} }
}

describe('botWorkerWakeup compact queue status row', () => {
  test('renders a botWorkerWakeup payload with --- and a 6-row table as a single-line non-removable status summary and strips system-reminder blocks', () => {
    setLocale('zh')
    const envelope = encodeDelegationEnvelope(SIX_ROW_TABLE_REPORT, '0bc7b2af-d2c3-47aa-bff0-5463fee7e95f')
    const rows = engineFollowUpRows({
      status: 'authoritative',
      items: [
        {
          state: 'pending',
          mutable: true,
          message: {
            uuid: 'wakeup-uuid-1',
            delivery: 'delegation',
            displayMetadata: { botWorkerWakeup: true, inputPresentation: 'steer' },
            value: [
              { type: 'text', text: envelope },
              {
                type: 'text',
                harnessEnvelope: 'system-reminder',
                text: '<system-reminder>\n### Active Tracked Items\n- secret runtime ledger\n</system-reminder>',
              },
            ],
          },
        },
      ],
    })

    expect(rows).toHaveLength(1)
    const wakeupRow = rows[0]!
    expect(wakeupRow.id).toBe('wakeup-uuid-1')
    expect(wakeupRow.summaryOnly).toBe(true)
    expect(wakeupRow.removable).toBe(false)
    expect(wakeupRow.previewDisabled).toBe(true)
    expect(wakeupRow.text).toBe('')
    expect(wakeupRow.fullText).toBe('')
    expect(wakeupRow.summary).toBe('收到子任务「只读规划 relay.example.com 免费直连拆分与平滑切换方案」完成汇报 · 等待当前回合结束后处理')
    expect(wakeupRow.summary).not.toContain('system-reminder')
    expect(wakeupRow.summary).not.toContain('Active Tracked Items')

    const followUpRow: FollowUpRow = {
      id: `engine:${wakeupRow.id}`,
      readOnly: true,
      removable: wakeupRow.removable,
      mutationPending: false,
      paused: false,
      pausedTitle: '',
      pausedDetail: '',
      dispatching: wakeupRow.reserved,
      preview: wakeupRow.text,
      fullText: wakeupRow.fullText,
      previewDisabled: wakeupRow.previewDisabled,
      summary: wakeupRow.summary || '',
      summaryOnly: !!wakeupRow.summaryOnly,
      thumbnail: null,
    }
    const html = renderToStaticMarkup(
      createElement(QueueRow, {
        row: followUpRow,
        handlers: inertHandlers(),
        drag: idleDrag(),
        reorderable: false,
        queueingEnabled: true,
      }),
    )

    expect(html).toContain('收到子任务「只读规划 relay.example.com 免费直连拆分与平滑切换方案」完成汇报 · 等待当前回合结束后处理')
    expect(html).not.toContain('data-follow-up-action="delete"')
    expect(html).not.toContain('data-follow-up-action="send-now"')
    expect(html).not.toContain('data-follow-up-preview')
    expect(html).not.toContain('title=')
    expect(html).not.toContain('data-klaus-tip')
    expect(html).not.toContain('<hr')
    expect(html).not.toContain('<table')
  })

  test('covers failed, needs_you, usage_limit, batched, scheduled, and follow-up check wakeups in English and Chinese', () => {
    setLocale('en')
    expect(formatBotWakeupQueueSummary('Task "Audit relay traffic" completed this turn:\n\nAll good.')).toBe(
      'Subtask "Audit relay traffic" completed · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary('Task "Deploy edge config" encountered an error:\n\nTimeout')).toBe(
      'Subtask "Deploy edge config" error report · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary('Task "Merge release branch" is waiting for your confirmation or answer:\n\nConfirm?')).toBe(
      'Subtask "Merge release branch" needs confirmation · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary('Task "Nightly sweep" is paused waiting for usage or rate limits to reset.')).toBe(
      'Subtask "Nightly sweep" rate-limit update · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary('The following 3 background tasks updated while this Bot was paused.')).toBe(
      '3 subtask updates received · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary(JSON.stringify({ task: 'Daily health check', status: 'failed', error: '502' }))).toBe(
      'Scheduled task "Daily health check" error report · waiting for current turn to finish',
    )
    expect(formatBotWakeupQueueSummary(JSON.stringify({ followupCheckId: 'chk-1', title: 'Verify DNS cutover', status: 'done' }))).toBe(
      'Follow-up check "Verify DNS cutover" report · waiting for current turn to finish',
    )

    setLocale('zh')
    expect(formatBotWakeupQueueSummary('任务「核查证书有效期」执行出错：\n\n连接超时')).toBe(
      '收到子任务「核查证书有效期」异常汇报 · 等待当前回合结束后处理',
    )
    expect(formatBotWakeupQueueSummary('任务「确认回滚窗口」正在等待你的确认或补充信息：\n\n请拍板')).toBe(
      '收到子任务「确认回滚窗口」待确认汇报 · 等待当前回合结束后处理',
    )
    expect(formatBotWakeupQueueSummary('以下 2 个后台任务产生了待同步的更新，请一并汇总汇报给用户：')).toBe(
      '收到 2 个子任务状态汇报 · 等待当前回合结束后处理',
    )
    expect(formatBotWakeupQueueSummary(JSON.stringify({ task: '边缘节点每日健康巡检', status: 'completed', result: 'ok' }))).toBe(
      '收到定时任务「边缘节点每日健康巡检」运行汇报 · 等待当前回合结束后处理',
    )
  })

  test('detects historical persisted wakeup envelopes even when displayMetadata is absent', () => {
    setLocale('zh')
    const envelope = encodeDelegationEnvelope('任务「清理临时日志」已完成本轮处理。', 'worker-thread-9')
    const rows = engineFollowUpRows({
      status: 'authoritative',
      items: [{ state: 'pending', mutable: true, message: { uuid: 'legacy-wakeup', value: envelope } }],
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.removable).toBe(false)
    expect(rows[0]!.summaryOnly).toBe(true)
    expect(rows[0]!.summary).toBe('收到子任务「清理临时日志」完成汇报 · 等待当前回合结束后处理')
  })
})

describe('system-reminder filtering and ordinary cross-chat delegation prefix', () => {
  test('drops rows whose only content is a host system-reminder block and strips reminders from user steers', () => {
    const rows = engineFollowUpRows({
      status: 'authoritative',
      items: [
        {
          state: 'pending',
          mutable: true,
          message: {
            uuid: 'reminder-only',
            value: [{ type: 'text', harnessEnvelope: 'system-reminder', text: '<system-reminder>internal</system-reminder>' }],
          },
        },
        {
          state: 'pending',
          mutable: true,
          message: {
            uuid: 'user-with-reminder',
            delivery: 'user',
            value: [
              { type: 'text', text: '<!-- klaus-steered-message -->' },
              { type: 'text', text: '顺便看下 `relay.access.log`' },
              { type: 'text', harnessEnvelope: 'system-reminder', text: '<system-reminder>### Active Tracked Items\nfoo</system-reminder>' },
            ],
          },
        },
      ],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]!.id).toBe('user-with-reminder')
    expect(rows[0]!.text).toBe('顺便看下 `relay.access.log`')
    expect(rows[0]!.removable).toBe(true)
  })

  test('prefixes ordinary non-wakeup cross-chat delegations with a lightweight source label while preserving fullText', () => {
    setLocale('zh')
    const body = '请协助确认源站缓存刷新情况\n\n---\n\n| 节点 | 状态 |\n|---|---|\n| edge-1 | 正常 |'
    const envelope = encodeDelegationEnvelope(body, 'peer-chat-42')
    const rows = engineFollowUpRows({
      status: 'authoritative',
      items: [
        {
          state: 'pending',
          mutable: true,
          message: {
            uuid: 'peer-del-1',
            delivery: 'delegation',
            value: [{ type: 'text', text: envelope }],
          },
        },
      ],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]!.text.startsWith('来自其他对话：请协助确认源站缓存刷新情况')).toBe(true)
    expect(rows[0]!.text).not.toContain('\n')
    expect(rows[0]!.text).not.toContain('|---|')
    expect(rows[0]!.fullText).toBe(body)
  })
})

describe('single-line preview collapsing and fullText preservation', () => {
  test('collapses multi-line markdown with --- and a 6-row GFM table into <= 200 chars single-line preview while keeping fullText intact', () => {
    const userMultiline = [
      '请帮我对比下面 6 项指标：',
      '',
      '---',
      '',
      '| 指标 | 变更前 | 变更后 |',
      '| --- | :---: | ---: |',
      '| 峰值延迟 | `128ms` | `42ms` |',
      '| 错误率 | `0.12%` | `0.00%` |',
      '| 带宽吞吐 | `85Mbps` | `21Mbps` |',
      '| 连接复用率 | `61%` | `94%` |',
      '| 回源请求数 | `12033` | `418` |',
      '| 内存占用 | `412MB` | `398MB` |',
      '',
      '---',
      '',
      '确认无误后再整理成简报，并且附带一段超长补充说明确保总长度超过两百个字符上限从而验证截断逻辑与反引号闭合保护不会破坏行内代码渲染效果。',
    ].join('\n')

    const collapsed = collapseQueuePreviewLine(userMultiline)
    expect(collapsed).not.toContain('\n')
    expect(collapsed).not.toContain('---')
    expect(collapsed).not.toContain('| --- |')
    expect(collapsed.length).toBeLessThanOrEqual(MAX_QUEUE_PREVIEW_CHARS)
    expect(collapsed.startsWith('请帮我对比下面 6 项指标：')).toBe(true)
    expect(collapsed).toContain('指标 · 变更前 · 变更后')

    const clientContent = queuedRowContent(
      { displayText: userMultiline, finalText: userMultiline },
      { previewOf: text => text, resolveMediaUrl: () => '' },
    )
    expect(clientContent.text).toBe(collapsed)
    expect(clientContent.fullText).toBe(userMultiline)

    const renderedHtml = renderToStaticMarkup(
      createElement(QueueRow, {
        row: {
          id: 'client-table-row',
          mutationPending: false,
          paused: false,
          pausedTitle: '',
          pausedDetail: '',
          dispatching: false,
          preview: clientContent.text,
          fullText: clientContent.fullText,
          summary: '',
          summaryOnly: false,
          thumbnail: null,
        },
        handlers: inertHandlers(),
        drag: idleDrag(),
        reorderable: false,
        queueingEnabled: true,
      }),
    )

    expect(renderedHtml).not.toContain('<hr')
    expect(renderedHtml).not.toContain('<table')
    expect(renderedHtml).not.toContain('<br')
    expect(renderedHtml).toContain('data-follow-up-preview=""')

    const popoverHtml = renderQueuePreviewMarkdownHtml(clientContent.fullText!)
    expect(popoverHtml).toContain('<hr')
    expect(popoverHtml).toContain('<div class="follow-up-preview-table-wrap"><table')
    expect(popoverHtml).toContain('<thead>')
    expect(popoverHtml).toContain('<tbody>')
    expect(popoverHtml).toContain('<code>128ms</code>')
    expect(popoverHtml).toContain('<code>42ms</code>')
    expect(popoverHtml).not.toContain('| --- |')
    expect(popoverHtml).not.toContain('`128ms`')
  })

  test('sanitizes unsafe HTML and dangerous link schemes inside the expanded Markdown preview popover', () => {
    const untrusted = [
      '### 安全审计',
      '<script>window.__pwned = true</script>',
      '<img src="x" onerror="window.__pwned = true">',
      '[危险脚本](javascript:alert(1))',
      '[实体绕过](&#106;avascript:alert(2))',
      '[数据载荷](data:text/html,<script>alert(3)</script>)',
      '[合法外链](https://example.com/status)',
    ].join('\n\n')

    const html = renderQueuePreviewMarkdownHtml(untrusted)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('onerror=')
    expect(html).not.toContain('href="javascript:')
    expect(html).not.toContain('href="&#106;avascript:')
    expect(html).not.toContain('href="data:')
    expect(html).toContain('<span class="follow-up-preview-inert-link">危险脚本</span>')
    expect(html).toContain('<span class="follow-up-preview-inert-link">实体绕过</span>')
    expect(html).toContain('<span class="follow-up-preview-inert-link">数据载荷</span>')
    expect(html).toContain('<a href="https://example.com/status" target="_blank" rel="noopener noreferrer">合法外链</a>')
  })
})
