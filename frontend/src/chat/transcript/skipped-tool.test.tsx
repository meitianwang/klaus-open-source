import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ActivityToolData } from './activity-tool'

const previousWindow = (globalThis as any).window
const previousLang = (globalThis as any).window?.currentLang

let ActivityToolContent: typeof import('./activity-tool').ActivityToolContent
let activityToolPresentation: typeof import('./activity-tool').activityToolPresentation
let activityToolSummary: typeof import('./activity-tool').activityToolSummary
let EditActivityTool: typeof import('./activity-edit').EditActivityTool
let renderToolStatus: typeof import('./factories').renderToolStatus
let describeActivity: typeof import('./activity-model').describeActivity
let summarizeActivity: typeof import('./activity-model').summarizeActivity
let activitySummaryLabel: typeof import('./TranscriptView').activitySummaryLabel
let segmentsFromBlocks: typeof import('./TranscriptView').segmentsFromBlocks
let I18N: typeof import('../../i18n/messages').I18N
let ingestChatEvent: typeof import('../stream-store').ingestChatEvent
let getSessionStream: typeof import('../stream-store').getSessionStream
let retireSessionStream: typeof import('../stream-store').retireSessionStream

beforeAll(async () => {
  ;(globalThis as any).window = { ...(globalThis as any).window, addEventListener: () => {} }
  const activityTool = await import('./activity-tool')
  ActivityToolContent = activityTool.ActivityToolContent
  activityToolPresentation = activityTool.activityToolPresentation
  activityToolSummary = activityTool.activityToolSummary
  EditActivityTool = (await import('./activity-edit')).EditActivityTool
  renderToolStatus = (await import('./factories')).renderToolStatus
  const activityModel = await import('./activity-model')
  describeActivity = activityModel.describeActivity
  summarizeActivity = activityModel.summarizeActivity
  const transcript = await import('./TranscriptView')
  activitySummaryLabel = transcript.activitySummaryLabel
  segmentsFromBlocks = transcript.segmentsFromBlocks
  I18N = (await import('../../i18n/messages')).I18N
  const streamStore = await import('../stream-store')
  ingestChatEvent = streamStore.ingestChatEvent
  getSessionStream = streamStore.getSessionStream
  retireSessionStream = streamStore.retireSessionStream
})

afterAll(() => {
  if (previousWindow === undefined) delete (globalThis as any).window
  else {
    ;(globalThis as any).window = previousWindow
    if (previousLang === undefined) delete (globalThis as any).window.currentLang
    else (globalThis as any).window.currentLang = previousLang
  }
})

const translate = (locale: 'en' | 'zh') => (key: string) => I18N[locale][key] || key

describe('skipped sibling tool presentation', () => {
  test('renders neutral skipped summaries across tool kinds in English and Chinese', () => {
    const readTool: ActivityToolData = { toolCallId: 'c1', toolName: 'read', args: { path: 'src/app.ts' }, state: 'skipped' }
    const shellTool: ActivityToolData = { toolCallId: 'c2', toolName: 'bash', args: { command: 'npm test' }, state: 'skipped' }
    const searchTool: ActivityToolData = { toolCallId: 'c3', toolName: 'grep', args: { pattern: 'foo', path: 'src' }, state: 'skipped' }

    expect(activityToolSummary(activityToolPresentation(readTool), 'skipped', false, 'en')).toBe('Skipped reading src/app.ts')
    expect(activityToolSummary(activityToolPresentation(readTool), 'skipped', false, 'zh')).toBe('已跳过读取 src/app.ts')
    expect(activityToolSummary(activityToolPresentation(shellTool), 'skipped', false, 'en')).toBe('Skipped npm test')
    expect(activityToolSummary(activityToolPresentation(shellTool), 'skipped', false, 'zh')).toBe('已跳过 npm test')
    expect(activityToolSummary(activityToolPresentation(searchTool), 'skipped', false, 'en')).toBe('Skipped searching for foo in src')
    expect(activityToolSummary(activityToolPresentation(searchTool), 'skipped', false, 'zh')).toBe('已跳过在 src 中搜索“foo”')
  })

  test('shell and ordinary cards render neutral skipped state without green success check or red error dot', () => {
    const shellHtml = renderToStaticMarkup(
      <ActivityToolContent
        tool={{
          toolCallId: 'sh-1',
          toolName: 'bash',
          args: { command: 'rm -rf tmp' },
          state: 'skipped',
          output: 'Skipped because the turn paused for user input.',
        }}
        open={true}
        onToggle={() => {}}
        locale="en"
      />,
    )
    expect(shellHtml).toContain('data-tool-state="skipped"')
    expect(shellHtml).toContain('Skipped')
    expect(shellHtml).not.toContain('data-icon="check"')
    expect(shellHtml).not.toContain('errorIndicator')

    const readHtml = renderToStaticMarkup(
      <ActivityToolContent
        tool={{
          toolCallId: 'rd-1',
          toolName: 'read',
          args: { path: 'README.md' },
          state: 'skipped',
          output: 'Skipped because the turn paused for user input.',
        }}
        open={false}
        onToggle={() => {}}
        locale="zh"
      />,
    )
    expect(readHtml).toContain('data-tool-state="skipped"')
    expect(readHtml).toContain('已跳过读取 README.md')
    expect(readHtml).not.toContain('errorIndicator')
  })

  test('edit activity renders skipped label without diff counts or add/delete status dot', () => {
    const html = renderToStaticMarkup(
      <EditActivityTool
        tool={{
          toolCallId: 'ed-1',
          toolName: 'edit',
          args: { path: 'src/app.ts', old_string: 'old', new_string: 'new' },
          state: 'skipped',
          output: 'Skipped because the turn paused for user input.',
        }}
        open={true}
        onToggle={() => {}}
        locale="zh"
      />,
    )
    expect(html).toContain('data-edit-state="skipped"')
    expect(html).toContain('已跳过编辑')
    expect(html).toContain('已跳过的更改（未应用）')
    expect(html).not.toContain('data-kind="add"')
    expect(html).not.toContain('+1')
  })

  test('factories render localized skipped status badge and replay suppresses artifacts on skipped results', () => {
    const segments = segmentsFromBlocks([
      {
        type: 'tool_use',
        id: 't-skip-art',
        name: 'canvas_create',
        input: { path: '/tmp/a.canvas.tsx' },
        __result: {
          is_error: false,
          skipped: true,
          content: [{ type: 'text', text: 'Skipped after user input.' }],
          artifact: { kind: 'canvas', path: '/tmp/a.canvas.tsx' },
        },
      },
    ], undefined)
    expect(segments[0]?.tools?.[0]?.state).toBe('skipped')
    expect(segments[0]?.tools?.[0]?.output?.skipped).toBe(true)
    expect(segments[0]?.tools?.[0]?.output?.artifact).toBeUndefined()

    ;(globalThis as any).window.currentLang = 'zh'
    const zhBadge = renderToolStatus('skipped')
    expect(zhBadge).toContain('skipped')
    expect(zhBadge).toContain('已跳过')
    ;(globalThis as any).window.currentLang = 'en'
    const enBadge = renderToolStatus('skipped')
    expect(enBadge).toContain('skipped')
  })

  test('history replay and activity summaries treat skipped tools neutrally without counting them as completed edits or commands', () => {
    const segments = segmentsFromBlocks([
      {
        type: 'tool_use',
        id: 't-skip-1',
        name: 'edit',
        input: { path: 'src/a.ts', old_string: 'a', new_string: 'b' },
        __result: { is_error: false, skipped: true, content: [{ type: 'text', text: 'Skipped.' }] },
      },
      {
        type: 'tool_use',
        id: 't-skip-2',
        name: 'bash',
        input: { command: 'npm test' },
        __result: { is_error: false, skipped: true, content: [{ type: 'text', text: 'Skipped.' }] },
      },
    ], undefined)
    expect(segments).toHaveLength(1)
    expect(segments[0]!.tools?.map(t => t.state)).toEqual(['skipped', 'skipped'])

    const summary = summarizeActivity([
      { key: '1', value: null, grouping: 'tool', action: describeActivity('edit', { path: 'src/a.ts' }, 'skipped') },
      { key: '2', value: null, grouping: 'tool', action: describeActivity('bash', { command: 'npm test' }, 'skipped') },
    ])
    expect(summary.edits).toBe(0)
    expect(summary.commands).toBe(0)
    expect(summary.skipped).toBe(2)

    ;(globalThis as any).window.currentLang = 'en'
    expect(activitySummaryLabel(translate('en'), { mode: 'summary', summary })).toBe('Skipped 2 tools')
    ;(globalThis as any).window.currentLang = 'zh'
    expect(activitySummaryLabel(translate('zh'), { mode: 'summary', summary })).toBe('跳过了 2 个工具')
  })

  test('stream-store publishes a skipped live tool card even when tool_start was never emitted', () => {
    const sessionId = `sess-skip-live-test-${Date.now()}`
    ingestChatEvent({
      type: 'tool_end',
      sessionId,
      turnId: 'turn-1',
      toolCallId: 'call-skip-1',
      toolName: 'edit',
      args: { path: 'src/a.ts', old_string: 'x', new_string: 'y' },
      isError: false,
      skipped: true,
      content: 'Skipped after user input.',
    })
    const state = getSessionStream(sessionId)
    expect(state.tools['call-skip-1']?.status).toBe('skipped')
    expect(state.tools['call-skip-1']?.args).toEqual({ path: 'src/a.ts', old_string: 'x', new_string: 'y' })
    expect(state.tools['call-skip-1']?.content).toBe('Skipped after user input.')
    expect(state.liveUnits.some(unit => unit.type === 'live-tools' && unit.order.includes('call-skip-1'))).toBe(true)
    retireSessionStream(sessionId)
  })
})
