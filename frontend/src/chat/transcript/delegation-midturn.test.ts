// A delegation delivered MID-TURN is drained by the engine into the turn's last
// tool result, so it never becomes a `user` message of its own. Its transcript
// presence therefore has to be reconstructed at projection time: the envelope is
// split out of the tool output (segmentsFromBlocks), lifted into a first-class
// `delegation` unit (unitsFromMessages), and kept as a PERSISTENT section of the
// turn fold at its arrival position, so a collapsed turn still shows that a
// message arrived exactly where it arrived (foldUnits). A steered message
// renders exactly like an idle-delivered one, which is the shape these tests pin.
import { describe, expect, test } from 'bun:test'

;(globalThis as any).window = { addEventListener: () => {}, currentLang: 'en', klaus: { media: { url: (p: string) => p } } }

const { unitsFromMessages, foldUnits, segmentsFromBlocks, editTargetFor } = await import('./TranscriptView')
const { encodeDelegationEnvelope, parseDelegationEnvelope, findEmbeddedDelegationEnvelopes, isBotWorkerWakeupMessage, buildBotDelegationProvenanceReminder, stripTrailingHostSystemReminders } = await import('../../../../contracts/thread-delegation')
const { deviceNameForHost, ensureDeviceNamesLoaded, requestDeviceName, setDeviceNamesForTest } = await import('../device-names')
const { renderDelegationLabelHtml, renderDelegationLabelParsedHtml } = await import('./factories')

const ENVELOPE = encodeDelegationEnvelope('Stop and report what you found.', 'sender-thread')

test('scheduled summaries retain one navigation card only on the matching report turn', () => {
  const link = '::created-thread{threadId="source"}'
  for (const text of ['Result', `Result\n\n${link}`]) {
    const units = unitsFromMessages([
      { role: 'user', text: ENVELOPE, turnId: 'report', localRender: { botWorkerWakeup: true, reportOnly: true, reportSessionId: 'source' } },
      { role: 'assistant', turnId: 'report', text, isFinalReply: true },
      { role: 'assistant', turnId: 'manual', text: 'Later' },
    ])
    expect(units.map(unit => unit.segment?.text)).toEqual([`Result\n\n${link}`, 'Later'])
  }
})
const ENVELOPE_WITH_HOST = encodeDelegationEnvelope('Second arrival.', 'sender-thread', 'remote-host')

function replayMessage(content: any[], overrides: Record<string, unknown> = {}): any {
  return { role: 'assistant', contentBlocks: content, turnId: 'turn-1', ...overrides }
}

describe('a mid-turn delegation is lifted out of its tool result', () => {
  test('segmentsFromBlocks strips the envelope from the tool output and records it', () => {
    const segments = segmentsFromBlocks([
      { type: 'tool_use', id: 'call-1', name: 'read', input: { path: '/tmp/a.ts' }, __result: { content: [{ type: 'text', text: 'line one' }, { type: 'text', text: ENVELOPE }] } },
    ], undefined)
    const tools = segments.find(s => s.kind === 'tools')
    expect(tools).toBeTruthy()
    expect(tools!.tools![0].output?.text).toBe('line one')
    expect(tools!.delegations).toHaveLength(1)
    expect(tools!.delegations![0].input).toBe('Stop and report what you found.')
    expect(tools!.delegations![0].sourceThreadId).toBe('sender-thread')
  })

  test('unitsFromMessages emits a delegation unit after the tools unit', () => {
    const units = unitsFromMessages([replayMessage([
      { type: 'tool_use', id: 'call-1', name: 'read', input: { path: '/tmp/a.ts' }, __result: { content: [{ type: 'text', text: 'out' }, { type: 'text', text: ENVELOPE }] } },
    ])])
    const kinds = units.map(u => u.type)
    expect(kinds).toContain('delegation')
    const delegation = units.find(u => u.type === 'delegation')!
    expect(delegation.delegation?.input).toBe('Stop and report what you found.')
    expect(delegation.msg?.text).toContain('sender-thread')
    // The tools unit stays; the envelope no longer rides its output.
    const tools = units.find(u => u.type === 'tools')!
    expect(tools.segment!.tools![0].output?.text).toBe('out')
    expect(tools.segment!.delegations).toHaveLength(0)
  })

  test('two envelopes in one result become two units in arrival order', () => {
    const units = unitsFromMessages([replayMessage([
      { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: ENVELOPE }, { type: 'text', text: ENVELOPE_WITH_HOST }] } },
    ])])
    const delegations = units.filter(u => u.type === 'delegation')
    expect(delegations).toHaveLength(2)
    expect(delegations[0]!.delegation?.input).toBe('Stop and report what you found.')
    expect(delegations[1]!.delegation?.input).toBe('Second arrival.')
    expect(delegations[1]!.delegation?.sourceHostId).toBe('remote-host')
  })

  test('foldUnits keeps the delegation visible inside the fold at its arrival position', () => {
    const units = unitsFromMessages([
      replayMessage([
        { type: 'text', text: 'working' },
        { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { content: [{ type: 'text', text: 'out' }, { type: 'text', text: ENVELOPE }] } },
        { type: 'text', text: 'final answer', phase: 'final_answer', isFinalReply: true },
      ], { isFinalReply: true }),
    ])
    const nodes = foldUnits(units, null, { 'turn-1': 'completed' }, {})
    // A steered message renders where it ARRIVED: between
    // the activity that preceded it and the activity that followed, not floated
    // above the whole turn. It is therefore a section of the turn fold — but a
    // persistent one, so collapsing the turn's activity never hides it.
    const standalone = nodes.filter((n): n is Extract<typeof n, { kind: 'unit' }> => n.kind === 'unit' && n.unit.type === 'delegation')
    expect(standalone).toHaveLength(0)
    const fold = nodes.find((n): n is Extract<typeof n, { kind: 'turn-fold' }> => n.kind === 'turn-fold')
    expect(fold).toBeTruthy()
    const insideFold = fold!.items.filter((item: any) => item.kind === 'unit' && item.unit.type === 'delegation')
    expect(insideFold).toHaveLength(1)
    expect((insideFold[0] as any).unit.delegation?.input).toBe('Stop and report what you found.')
    // The bubble sits AFTER the activity section that was running when it
    // arrived, and the fold's message count no longer counts a message as work.
    const delegationIndex = fold!.items.indexOf(insideFold[0] as any)
    expect(delegationIndex).toBeGreaterThan(0)
    expect(fold!.items.slice(0, delegationIndex).some((item: any) =>
      item.kind === 'activity-fold' || (item.kind === 'unit' && item.unit.type === 'tools'))).toBe(true)
  })

  test('legacy flat tool output still extracts a trailing delegation', () => {
    const units = unitsFromMessages([replayMessage([
      { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { text: `out\n${ENVELOPE}` } },
    ])])
    expect(units.filter(u => u.type === 'delegation')).toHaveLength(1)
    expect(units.find(u => u.type === 'tools')?.segment?.tools?.[0]?.output?.text).toBe('out')
  })

  test('structured tool output keeps source literals and shell output intact', () => {
    const cases = [
      ['read', "   42\t<klaus-delegation><input><input>inner</input></input></klaus-delegation>"],
      ['read', "   67\t<klaus-delegation><input>unclosed',\n   68\t'prose before <klaus-delegation><input>x</input></klaus-delegation>'"],
      ['read', "   69\t<klaus-delegation><input>one</input></klaus-delegation><klaus-delegation><input>two</input></klaus-delegation>"],
      ['bash', `Exit code: 0\nOutput:\n${ENVELOPE}`],
    ]
    for (const [name, text] of cases) {
      const units = unitsFromMessages([replayMessage([
        { type: 'tool_use', id: 'call-1', name, input: {}, __result: { content: [{ type: 'text', text }] } },
      ])])
      expect(units.filter(u => u.type === 'delegation')).toHaveLength(0)
      expect(units.find(u => u.type === 'tools')?.segment?.tools?.[0]?.output?.text).toBe(text)
    }
  })

  test('plain tool output without an envelope yields no delegation units', () => {
    const units = unitsFromMessages([replayMessage([
      { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { content: [{ type: 'text', text: 'plain output' }] } },
    ])])
    expect(units.filter(u => u.type === 'delegation')).toHaveLength(0)
  })

  test('a turn OPENED by a delivered envelope keeps its bubble outside the fold', () => {
    // The shape the engine produces when a delivery STARTS the recipient's turn:
    // no user row carries the turn id, so the envelope-only user message is the
    // group's FIRST unit. The lift must not depend on the mid-turn payload — an
    // idle-delivered envelope unit carries none, and a payload-gated filter drops
    // exactly this case into the fold (the 0.4.14 regression).
    const units = unitsFromMessages([
      { role: 'user', uuid: 'msg-envelope', text: ENVELOPE },
      replayMessage([
        { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { content: [{ type: 'text', text: 'out' }] } },
        { type: 'text', text: 'done, acknowledged', phase: 'final_answer', isFinalReply: true },
      ], { isFinalReply: true }),
    ])
    const nodes = foldUnits(units, null, { 'turn-1': 'completed' }, {})
    const standalone = nodes.filter((n): n is Extract<typeof n, { kind: 'unit' }> => n.kind === 'unit' && n.unit.type === 'delegation')
    expect(standalone).toHaveLength(1)
    expect(standalone[0]!.unit.msg?.text).toBe(ENVELOPE)
    const fold = nodes.find(n => n.kind === 'turn-fold')
    expect(fold).toBeTruthy()
    const insideFold = fold!.items.filter((item: any) => item.kind === 'unit' && item.unit.type === 'delegation')
    expect(insideFold).toHaveLength(0)
  })
})

describe('the device dimension of a cross-computer delegation', () => {
  const REMOTE = encodeDelegationEnvelope('Hello from the other machine.', 'thread-a', 'device-mini')

  test('a local delivery keeps the unqualified provenance line', () => {
    const html = renderDelegationLabelHtml(encodeDelegationEnvelope('hi', 'thread-a'))
    expect(html).toContain('Sent by Klaus from another chat')
    expect(html).not.toContain('computer')
  })

  test('this computer\'s device id still offers a local source link', () => {
    setDeviceNamesForTest([{ id: 'device-pro', name: 'This computer', isCurrent: true }], 'device-pro')
    const html = renderDelegationLabelParsedHtml('device-pro', 'thread-a')
    expect(html).toContain('Sent by Klaus from another chat')
    expect(html).toContain('data-delegation-source-id="thread-a"')
  })

  test('a cross-computer delivery names the sending computer once resolved', () => {
    setDeviceNamesForTest([{ id: 'device-mini', name: 'Mac mini' }], 'device-pro')
    const html = renderDelegationLabelHtml(REMOTE)
    expect(html).toContain('Sent by a chat on Mac mini')
    expect(html).not.toContain('another chat')
    expect(html).not.toContain('data-delegation-source-id')
  })

  test('an unresolvable remote host says another computer, never a raw id', () => {
    setDeviceNamesForTest([], 'device-pro')
    const html = renderDelegationLabelParsedHtml('device-unknown')
    expect(html).toContain('Sent by a chat on another computer')
    expect(html).not.toContain('device-unknown')
    expect(html).not.toContain('<button')
  })

  test('the mid-turn card carries the same device-qualified line', () => {
    setDeviceNamesForTest([{ id: 'device-mini', name: 'Mac mini' }], 'device-pro')
    const html = renderDelegationLabelParsedHtml('device-mini')
    expect(html).toContain('Sent by a chat on Mac mini')
  })

  test('an unknown device found after the first list refreshes the label once', async () => {
    const original = (window as any).klaus
    let calls = 0
    ;(window as any).klaus = { ...original, settings: { ...original?.settings, mobileBridge: { devices: async () => {
      calls++
      return { ok: true, devices: calls === 1 ? [] : [{ id: 'late-device', name: 'Mac mini' }] }
    } } } }
    try {
      await ensureDeviceNamesLoaded()
      expect(deviceNameForHost('late-device')).toBe('')
      requestDeviceName('late-device')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(calls).toBe(2)
      expect(renderDelegationLabelParsedHtml('late-device')).toContain('Sent by a chat on Mac mini')
      requestDeviceName('late-device')
      expect(calls).toBe(2)
    } finally {
      ;(window as any).klaus = original
    }
  })

  test('an unresolved device is retried on a later render, not on every render', async () => {
    const original = (window as any).klaus
    const originalNow = Date.now
    let now = 1_000_000
    let calls = 0
    Date.now = () => now
    ;(window as any).klaus = { ...original, settings: { ...original?.settings, mobileBridge: { devices: async () => {
      calls++
      return { ok: true, devices: calls === 1 ? [] : [{ id: 'device-later', name: 'Mac mini' }] }
    } } } }
    try {
      expect(deviceNameForHost('device-later')).toBe('')
      await new Promise(resolve => setTimeout(resolve, 0))
      requestDeviceName('device-later')
      expect(calls).toBe(1)
      now += 60_000
      requestDeviceName('device-later')
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(calls).toBe(2)
      expect(deviceNameForHost('device-later')).toBe('Mac mini')
    } finally {
      Date.now = originalNow
      ;(window as any).klaus = original
    }
  })
})

test('lifts mid-turn attachments into the clean user display snapshot', () => {
  const attachments = [
    { name: 'diagram.png', path: '/uploads/diagram.png', mimeType: 'image/png' },
    { name: 'report.pdf', path: '/uploads/report.pdf', mimeType: 'application/pdf' },
  ]
  const prose = 'Review the diagram and report.'
  const envelope = encodeDelegationEnvelope(prose, 'sender-thread', undefined, attachments)
  const units = unitsFromMessages([replayMessage([
    { type: 'tool_use', id: 'call-1', name: 'read', input: {}, __result: { content: [{ type: 'text', text: 'Tool output' }, { type: 'text', text: envelope }] } },
  ])])
  const lifted = units.filter(unit => unit.type === 'delegation')
  expect(lifted).toHaveLength(1)
  expect(lifted[0]?.msg.localRender).toMatchObject({ displayText: prose, attachments: [
    { name: 'diagram.png', path: '/uploads/diagram.png', type: 'image' },
    { name: 'report.pdf', path: '/uploads/report.pdf', type: 'file' },
  ] })
  expect(lifted[0]?.msg.contentBlocks).toBeUndefined()
})

describe('Bot coordinator wakeups and trailing system reminders', () => {
  const REMINDER = '<system-reminder>\n### Dispatched Worker Conversations\n- "扫描本机剪辑工程与成片记录" (threadId: worker-1) — status: done\n</system-reminder>'

  test('trailing host system-reminder blocks do not break envelope parsing while prose after the envelope still rejects', () => {
    const peerEnvelope = `${encodeDelegationEnvelope('Check staging logs please.', 'bot-home-a')}\n\n${REMINDER}`
    expect(parseDelegationEnvelope(peerEnvelope)).toEqual({
      sourceThreadId: 'bot-home-a',
      input: 'Check staging logs please.',
    })
    expect(parseDelegationEnvelope(`${encodeDelegationEnvelope('hi', 'bot-home-a')}\nTrailing human prose`)).toBeNull()

    const embedded = findEmbeddedDelegationEnvelopes(`stdout line\n${peerEnvelope}`)
    expect(embedded).toHaveLength(1)
    expect(embedded[0]?.before).toBe('stdout line\n')
    expect(embedded[0]?.parsed).toEqual({
      sourceThreadId: 'bot-home-a',
      input: 'Check staging logs please.',
    })
  })

  test('a peer delegation carrying a trailing system-reminder stays a delegation unit instead of falling back to a human user row', () => {
    const peerWithReminder = `${encodeDelegationEnvelope('Please inspect clip timeline.', 'peer-bot-session')}\n\n${REMINDER}`
    const units = unitsFromMessages([
      { role: 'user', uuid: 'u-peer', turnId: 't-peer', text: peerWithReminder, localRender: { displayText: 'Please inspect clip timeline.' } },
    ])
    expect(units).toHaveLength(1)
    expect(units[0]?.type).toBe('delegation')
    expect(renderDelegationLabelHtml(peerWithReminder)).toContain('data-delegation-source-id="peer-bot-session"')
  })

  test('automatic Worker wakeups (explicit metadata and historical persisted rollouts) never render as user or delegation bubbles and preserve editTargetFor on the real user turn', () => {
    const historicalWakeup = `${encodeDelegationEnvelope(
      '任务「扫描本机剪辑工程与成片记录」已完成本轮处理：\n\n已完成本机常见视频剪辑工程、草稿与成片目录的只读扫描。\n### 工程与录制目录\n- `thv-demo`',
      'worker-95905a0c',
    )}\n\n${REMINDER}`
    expect(isBotWorkerWakeupMessage(historicalWakeup, { displayText: '任务「扫描本机剪辑工程与成片记录」已完成本轮处理：' })).toBe(true)

    const units = unitsFromMessages([
      { role: 'user', uuid: '11111111-2222-4333-8444-555555555555', turnId: 'turn-user-1', text: '看下本机都剪辑过什么' },
      replayMessage([
        { type: 'text', text: '已派发独立任务扫描，完成后同步结果。', phase: 'final_answer' },
      ], { turnId: 'turn-user-1', isFinalReply: true }),
      // Historical wakeup without `botWorkerWakeup: true` in `localRender` + trailing `<system-reminder>`
      { role: 'user', uuid: '22222222-2222-4333-8444-666666666666', turnId: 'delegation-wakeup-1', text: historicalWakeup, localRender: { displayText: 'raw worker markdown dump' } },
      replayMessage([
        { type: 'tool_use', id: 'call-read', name: 'read_thread', input: { threadId: 'worker-95905a0c' }, __result: { content: [{ type: 'text', text: '{"ok":true}' }] } },
        { type: 'text', text: '本机剪辑记录主要集中在 **自动化口播工程** 与 **剪映草稿**。', phase: 'final_answer' },
      ], { turnId: 'delegation-wakeup-1', isFinalReply: true }),
    ])

    // Only the real user message exists; zero fake user or delegation unit for the Worker wakeup!
    expect(units.filter(u => u.type === 'user')).toHaveLength(1)
    expect(units.filter(u => u.type === 'delegation')).toHaveLength(0)
    expect(editTargetFor(units, [])).toEqual({
      uuid: '11111111-2222-4333-8444-555555555555',
      turnId: 'turn-user-1',
    })

    const nodes = foldUnits(units, null, { 'turn-user-1': 'completed', 'delegation-wakeup-1': 'completed' }, {})
    const textNodes = nodes.filter((n): n is Extract<typeof n, { kind: 'unit' }> => n.kind === 'unit' && n.unit.type === 'text')
    expect(textNodes.map(n => n.unit.segment?.text)).toEqual([
      '已派发独立任务扫描，完成后同步结果。',
      '本机剪辑记录主要集中在 **自动化口ᅭ工程**'.replace('ᅭ', '播') + ' 与 **剪映草稿**。',
    ])
  })

  test('mid-turn steered Worker wakeups are stripped from both structured and flat tool outputs without lifting a delegation bubble', () => {
    const steeredWakeup = `${encodeDelegationEnvelope('Task "Build check" completed this turn:\n\nAll 42 checks passed.', 'worker-2')}\n\n${REMINDER}`
    const structuredUnits = unitsFromMessages([
      replayMessage([
        { type: 'tool_use', id: 'call-bash-1', name: 'bash', input: { command: 'ls' }, __result: { content: [{ type: 'text', text: 'file-a.mp4' }, { type: 'text', text: steeredWakeup }] } },
      ]),
    ])
    expect(structuredUnits.filter(u => u.type === 'delegation')).toHaveLength(0)
    expect(structuredUnits.find(u => u.type === 'tools')?.segment?.tools?.[0]?.output?.text).toBe('file-a.mp4')

    const flatUnits = unitsFromMessages([
      replayMessage([
        { type: 'tool_use', id: 'call-bash-2', name: 'bash', input: { command: 'ls' }, __result: `file-a.mp4\n${steeredWakeup}` },
      ]),
    ])
    expect(flatUnits.filter(u => u.type === 'delegation')).toHaveLength(0)
    expect(flatUnits.find(u => u.type === 'tools')?.segment?.tools?.[0]?.output?.text).toBe('file-a.mp4')
  })

  test('host-verified Resident Bot and scheduled Bot provenance reminders are stripped cleanly on both structured and legacy flat delegation paths', () => {
    const attendedReminder = buildBotDelegationProvenanceReminder({
      botId: 'bot-media',
      botName: '内容与自媒体 Bot',
      sourceThreadId: 'bot-home-media',
      unattended: false,
      channel: 'coordinator',
    })
    const scheduledReminder = buildBotDelegationProvenanceReminder({
      botId: 'bot-media',
      botName: '内容与自媒体 Bot',
      sourceThreadId: 'bot-cron-media',
      unattended: true,
      channel: 'coordinator',
    })
    const prompt = '主人已拍板，这个直接发布吧。'
    const envelope = encodeDelegationEnvelope(prompt, 'bot-home-media')

    // 1. Structured mid-turn tool result with isolated `harnessEnvelope: 'system-reminder'` block.
    const structuredUnits = unitsFromMessages([
      replayMessage([
        {
          type: 'tool_use',
          id: 'call-render-1',
          name: 'bash',
          input: { command: 'echo ok' },
          __result: {
            content: [
              { type: 'text', text: 'render done' },
              { type: 'text', text: envelope },
              { type: 'text', text: `<system-reminder>\n${attendedReminder}\n</system-reminder>`, harnessEnvelope: 'system-reminder' },
            ],
          },
        },
      ]),
    ])
    const structuredDelegations = structuredUnits.filter(u => u.type === 'delegation')
    expect(structuredDelegations).toHaveLength(1)
    expect(structuredDelegations[0]?.delegation?.input).toBe(prompt)
    expect(structuredDelegations[0]?.msg?.text).not.toContain('[Host-Verified Resident Bot Coordinator]')
    expect(structuredUnits.find(u => u.type === 'tools')?.segment?.tools?.[0]?.output?.text).toBe('render done')

    // 2. Legacy flattened text with trailing `<system-reminder>` for both attended and scheduled Bot provenance.
    const flatAttended = `${envelope}\n\n<system-reminder>\n${attendedReminder}\n</system-reminder>`
    const flatScheduled = `${encodeDelegationEnvelope('定时巡检状态', 'bot-cron-media')}\n\n<system-reminder>\n${scheduledReminder}\n</system-reminder>`
    expect(parseDelegationEnvelope(flatAttended)).toEqual({ sourceThreadId: 'bot-home-media', input: prompt })
    expect(parseDelegationEnvelope(flatScheduled)).toEqual({ sourceThreadId: 'bot-cron-media', input: '定时巡检状态' })
    expect(stripTrailingHostSystemReminders(`正文\n\n<system-reminder>\n${attendedReminder}\n</system-reminder>`)).toBe('正文')
    expect(stripTrailingHostSystemReminders(`正文\n\n<system-reminder>\n${scheduledReminder}\n</system-reminder>`)).toBe('正文')

    // 3. `renderDelegationLabelParsedHtml` resolves Bot name from explicit `localRender.senderBotName`.
    const labelHtml = renderDelegationLabelParsedHtml(undefined, 'bot-group-session', {
      senderBotId: 'bot-media',
      senderBotName: '内容与自媒体 Bot',
    })
    expect(labelHtml).toContain('内容与自媒体 Bot')
  })
})
