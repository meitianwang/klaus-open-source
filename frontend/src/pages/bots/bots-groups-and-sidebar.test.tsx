import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { layoutBotGroupFaceCluster } from '../../../../shared/bots'
import { icon } from '../../icons/registry'
import { DropdownSelect } from '../../components/DropdownSelect'
import { BotAppearancePicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar, BotNeutralOptionAvatar } from './BotAvatar'
import { BotGroupCreateView, BotGroupRoomStage } from './BotGroupRoom'
import { BotInlineDispatchedCard, renderBotCreatedThreadListHtml } from './BotsPage'
import { BotRightPanel } from './BotRightPanel'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  botGroupScopeId,
  getBotsState,
  handleBotGroupPushEvent,
  isBotHomeSession,
  isInternalBotMemberOrLookSession,
  openBotGroupRoom,
  openBotHomeChat,
  parseBotGroupScopeId,
  resetBotHomeChat,
  syncBotPanelSurfaceState,
  syncBotSessionsProjection,
  syncBotsRailSection,
  triggerBotMemoryTidyNow,
} from './store'
import {
  BotsSecondaryPane,
  parseBotsSidebarSectionsCollapse,
} from '../../chat/sidebar/secondary-module-panes'

let hadWindow = false
let prevWindow: unknown

beforeAll(() => {
  hadWindow = 'window' in globalThis
  prevWindow = (globalThis as any).window
  if (!hadWindow) {
    ;(globalThis as any).window = {
      currentLang: 'zh',
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return true },
    }
  } else {
    ;(globalThis as any).window.currentLang = 'zh'
  }
})

afterAll(() => {
  if (!hadWindow) {
    delete (globalThis as any).window
  } else {
    ;(globalThis as any).window = prevWindow
  }
})

test('BotsSecondaryPane renders collapsible 群聊 section above Bot section with independent header actions', () => {
  applyBotsSnapshot({
    seededDefault: true,
    order: ['default', 'bot-video', 'bot-ops'],
    bots: [
      {
        id: 'default',
        name: '开发 Bot',
        glyph: 'code',
        tone: 'cobalt',
        description: '项目开发调度',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-dev',
        createdAt: 1,
        updatedAt: 10,
        soulMarkdown: '',
        botDir: '/tmp/bots/default',
        memoryPath: '/tmp/bots/default/MEMORY.md',
      },
      {
        id: 'bot-video',
        name: '剪辑 Bot',
        glyph: 'video',
        tone: 'ember',
        description: '短视频剪辑',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-video',
        createdAt: 2,
        updatedAt: 20,
        soulMarkdown: '',
        botDir: '/tmp/bots/bot-video',
        memoryPath: '/tmp/bots/bot-video/MEMORY.md',
      },
      {
        id: 'bot-ops',
        name: '运维 Bot',
        glyph: 'ops',
        tone: 'moss',
        description: '资源巡检',
        skills: [],
        autonomy: 'auto',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'mornings', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-ops',
        createdAt: 3,
        updatedAt: 30,
        soulMarkdown: '',
        botDir: '/tmp/bots/bot-ops',
        memoryPath: '/tmp/bots/bot-ops/MEMORY.md',
      },
    ],
  })

  applyBotGroupsSnapshot({
    order: ['grp-release'],
    groups: [
      {
        id: 'grp-release',
        name: '发版协同群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'g-s-1', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-video', sessionId: 'g-s-2', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-ops', sessionId: 'g-s-3', lastSeenSequence: 0, joinedAt: 1 },
        ],
        replyMode: { kind: 'all' },
        createdAt: 10,
        updatedAt: 50,
        lastMessagePreview: '准备切基线',
        lastSpeakerName: '开发 Bot',
        unreadCount: 2,
        revision: 1,
        workingBotIds: [],
        memberSnapshots: [
          { botId: 'default', name: '开发 Bot', tone: 'cobalt', glyph: 'code', description: '', paused: false },
          { botId: 'bot-video', name: '剪辑 Bot', tone: 'ember', glyph: 'video', description: '', paused: false },
          { botId: 'bot-ops', name: '运维 Bot', tone: 'moss', glyph: 'ops', description: '', paused: false },
        ],
      },
    ],
  })

  const html = renderToStaticMarkup(<BotsSecondaryPane />)
  const groupsIdx = html.indexOf('data-bots-section="groups"')
  const botsIdx = html.indexOf('data-bots-section="bots"')
  expect(groupsIdx).toBeGreaterThan(-1)
  expect(botsIdx).toBeGreaterThan(groupsIdx)
  expect(html).toContain('data-section-toggle="groups"')
  expect(html).toContain('data-section-toggle="bots"')
  expect(html).toContain('data-action-new-bot-group="true"')
  expect(html).toContain('data-action-new-bot="true"')
  expect(html).toContain('data-bot-group-id="grp-release"')
  expect(html).toContain('发版协同群')
  expect(html).toContain('data-bot-id="default"')
  expect(html).toContain('data-bot-id="bot-video"')
  expect(html).toContain('data-bot-id="bot-ops"')
  expect(html).not.toContain(' title="')
  expect(html).not.toContain('data-klaus-tip=')
})

test('BotGroupAvatar cluster layout, bot-group scope helpers, and streaming push reducer work end to end', () => {
  expect(layoutBotGroupFaceCluster(2).slots.length).toBe(2)
  expect(layoutBotGroupFaceCluster(3).slots.length).toBe(3)
  expect(layoutBotGroupFaceCluster(5).slots.length).toBe(3)
  expect(layoutBotGroupFaceCluster(5).overflowCount).toBe(2)

  const avatarMarkup = renderToStaticMarkup(
    <BotGroupAvatar
      size={24}
      members={[
        { tone: 'cobalt', glyph: 'code' },
        { tone: 'ember', glyph: 'video' },
        { tone: 'moss', glyph: 'ops' },
      ]}
    />,
  )
  expect(avatarMarkup).toContain('svg')

  const scope = botGroupScopeId('grp-release')
  expect(scope).toBe('bot-group:grp-release')
  expect(parseBotGroupScopeId(scope)).toBe('grp-release')
  expect(isBotHomeSession(scope)).toBe(true)

  expect(parseBotsSidebarSectionsCollapse('{"groups":true,"bots":false}')).toEqual({
    groups: true,
    bots: false,
  })
  expect(parseBotsSidebarSectionsCollapse('invalid-json')).toEqual({
    groups: false,
    bots: false,
  })

  // Seed room state via `room-updated` and verify live `turn-delta` merges cleanly.
  const grp = getBotsState().groups[0]!
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: 'grp-release',
    group: grp,
    message: {
      id: 'msg-1',
      groupId: 'grp-release',
      sequence: 1,
      rootSequence: 1,
      author: { kind: 'user' },
      text: '@开发 Bot 检查一下构建',
      createdAt: 100,
      turns: [
        {
          turnId: 'turn-1',
          botId: 'default',
          botName: '开发 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          sessionId: 'g-s-1',
          round: 1,
          status: 'queued',
          text: '',
          createdThreadIds: [],
          startedAt: 100,
        },
      ],
    },
  })

  handleBotGroupPushEvent({
    type: 'turn-delta',
    groupId: 'grp-release',
    messageId: 'msg-1',
    turnId: 'turn-1',
    botId: 'default',
    status: 'streaming',
    text: '正在派发构建检查会话…',
    createdThreadIds: ['dispatched-build-1'],
  })

  const updatedTurn = getBotsState().roomsByGroupId['grp-release']?.messages[0]?.turns[0]
  expect(updatedTurn?.status).toBe('streaming')
  expect(updatedTurn?.text).toBe('正在派发构建检查会话…')
  expect(updatedTurn?.createdThreadIds).toEqual(['dispatched-build-1'])
})

test('BotGroupRoomStage, BotGroupCreateView, and BotRightPanel render complete group chat stage and composer without missing icons', async () => {
  syncBotsRailSection('bots')
  applyBotGroupsSnapshot({
    order: ['grp-empty'],
    groups: [
      {
        id: 'grp-empty',
        name: '我的工作群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'g-s-1', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-video', sessionId: 'g-s-2', lastSeenSequence: 0, joinedAt: 1 },
        ],
        replyMode: { kind: 'all' },
        createdAt: 10,
        updatedAt: 20,
        lastMessagePreview: '',
        lastSpeakerName: null,
        unreadCount: 0,
        revision: 1,
        workingBotIds: [],
        memberSnapshots: [
          { botId: 'default', name: '开发 Bot', tone: 'cobalt', glyph: 'code', description: '', paused: false },
          { botId: 'bot-video', name: '剪辑 Bot', tone: 'ember', glyph: 'video', description: '', paused: false },
        ],
      },
    ],
  })

  await openBotGroupRoom('grp-empty')

  const emptyStageHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(emptyStageHtml).toContain('data-bot-group-stage="grp-empty"')
  expect(emptyStageHtml).not.toContain('data-bot-group-error=')
  expect(emptyStageHtml).toContain('在「我的工作群」里开始多 Bot 协作')
  expect(emptyStageHtml).toContain('@开发 Bot')
  expect(emptyStageHtml).toContain('@剪辑 Bot')
  expect(emptyStageHtml).toContain('发消息给 我的工作群')
  expect(emptyStageHtml).toContain('icon-send')

  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: 'grp-empty',
    group: getBotsState().groups[0]!,
    message: {
      id: 'msg-collab-1',
      groupId: 'grp-empty',
      sequence: 1,
      rootSequence: 1,
      author: { kind: 'user' },
      text: '@所有人 汇报当前进展',
      createdAt: 200,
      turns: [
        {
          turnId: 'turn-dev',
          botId: 'default',
          botName: '开发 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          sessionId: 'g-s-1',
          round: 1,
          status: 'done',
          text: '已完成核心模块构建。',
          createdThreadIds: ['thread-dev-1'],
          startedAt: 201,
          finishedAt: 205,
        },
        {
          turnId: 'turn-video',
          botId: 'bot-video',
          botName: '剪辑 Bot',
          botTone: 'ember',
          botGlyph: 'video',
          sessionId: 'g-s-2',
          round: 2,
          handoffFromBotId: 'default',
          handoffFromBotName: '开发 Bot',
          status: 'streaming',
          text: '正在准备演示素材…',
          createdThreadIds: [],
          startedAt: 206,
        },
      ],
    },
  })

  const activeStageHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(activeStageHtml).not.toContain('data-bot-group-error=')
  expect(activeStageHtml).toContain('@所有人 汇报当前进展')
  expect(activeStageHtml).toContain('已完成核心模块构建。')
  expect(activeStageHtml).toContain('由 @开发 Bot 点名接力')
  expect(activeStageHtml).toContain('data-bot-dispatched-thread-id="thread-dev-1"')

  const createViewHtml = renderToStaticMarkup(<BotGroupCreateView />)
  expect(createViewHtml).toContain('新建多 Bot 群聊')

  for (const mode of ['bot-home', 'bot-chats', 'bot-persona'] as const) {
    syncBotPanelSurfaceState(mode, true)
    const panelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(panelHtml).toContain('我的工作群')
  }
})

test('every <Icon name="..."> literal in pages/bots resolves in KlausIcons registry', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url))
  const tsxFiles = readdirSync(dir).filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
  expect(tsxFiles.length).toBeGreaterThanOrEqual(4)
  for (const file of tsxFiles) {
    const source = readFileSync(join(dir, file), 'utf8')
    for (const match of source.matchAll(/<Icon\s+[^>]*name=["']([^"']+)["']/g)) {
      const iconName = match[1]!
      expect(() => icon(iconName)).not.toThrow()
    }
  }
})

test('custom Bot avatars render across BotAvatar, BotGroupAvatar, BotAppearancePicker, sidebar, group room, and right panel', async () => {
  const sampleAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

  const singleWithImg = renderToStaticMarkup(<BotAvatar tone="cobalt" glyph="code" avatarUrl={sampleAvatar} size={32} />)
  expect(singleWithImg).toContain('data-bot-avatar-custom="true"')
  expect(singleWithImg).toContain(`src="${sampleAvatar}"`)

  const singlePreset = renderToStaticMarkup(<BotAvatar tone="cobalt" glyph="code" size={32} />)
  expect(singlePreset).not.toContain('data-bot-avatar-custom="true"')
  expect(singlePreset).toContain('<svg')

  const clusterMixed = renderToStaticMarkup(
    <BotGroupAvatar
      size={28}
      members={[
        { tone: 'aurora', glyph: 'pen', avatarDataUrl: sampleAvatar },
        { tone: 'moss', glyph: 'ops' },
      ]}
    />,
  )
  expect(clusterMixed).toContain('data-group-slot-custom="true"')
  expect(clusterMixed).toContain(`src="${sampleAvatar}"`)
  expect(clusterMixed).toContain('<svg')

  const pickerEmptyHtml = renderToStaticMarkup(
    <BotAppearancePicker
      tone="cobalt"
      glyph="code"
      avatarDataUrl={null}
      onToneChange={() => {}}
      onGlyphChange={() => {}}
      onAvatarChange={() => {}}
    />,
  )
  expect(pickerEmptyHtml).toContain('上传头像')
  expect(pickerEmptyHtml).toContain('data-bot-avatar-file-input="true"')

  const pickerActiveHtml = renderToStaticMarkup(
    <BotAppearancePicker
      tone="aurora"
      glyph="pen"
      avatarDataUrl={sampleAvatar}
      onToneChange={() => {}}
      onGlyphChange={() => {}}
      onAvatarChange={() => {}}
    />,
  )
  expect(pickerActiveHtml).toContain('更换图片')
  expect(pickerActiveHtml).toContain('调整裁切')
  expect(pickerActiveHtml).toContain('恢复默认图标')
  expect(pickerActiveHtml).toContain('data-bot-avatar-custom-slot="true"')

  // Propagates live Bot custom avatar into existing group memberSnapshots and sidebar/group bubbles.
  applyBotsSnapshot({
    seededDefault: true,
    order: ['default', 'bot-video'],
    bots: [
      {
        id: 'default',
        name: '开发 Bot',
        glyph: 'code',
        tone: 'cobalt',
        avatarFile: 'avatar.png',
        avatarDataUrl: sampleAvatar,
        description: '代码开发',
        skills: [],
        autonomy: 'auto',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'bot-home-default',
        createdAt: 1,
        updatedAt: 99,
        soulMarkdown: '',
        botDir: '/tmp/default',
        memoryPath: '/tmp/mem-default',
      },
      {
        id: 'bot-video',
        name: '剪辑 Bot',
        glyph: 'video',
        tone: 'ember',
        description: '视频剪辑',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'bot-home-video',
        createdAt: 2,
        updatedAt: 2,
        soulMarkdown: '',
        botDir: '/tmp/video',
        memoryPath: '/tmp/mem-video',
      },
    ],
  })

  expect(getBotsState().groups[0]?.memberSnapshots[0]?.avatarDataUrl).toBe(sampleAvatar)
  const sidebarWithAvatarHtml = renderToStaticMarkup(<BotsSecondaryPane />)
  expect(sidebarWithAvatarHtml).toContain(`src="${sampleAvatar}"`)

  await openBotGroupRoom('grp-empty')
  const stageWithAvatarHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(stageWithAvatarHtml).toContain(`src="${sampleAvatar}"`)
})

test('DropdownSelect renders custom Klaus dropdown with Bot avatars and pages/bots + pages/channels avoid native <select>', () => {
  const sampleAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const responderHtml = renderToStaticMarkup(
    <DropdownSelect
      triggerId="ch-responder-feishu"
      block
      value="default"
      items={[
        { value: '', label: '默认助手（不指定特定 Bot）', leading: <BotNeutralOptionAvatar size={18} /> },
        { value: 'default', label: '默认 Bot', leading: <BotAvatar tone="cobalt" glyph="bot" avatarUrl={sampleAvatar} size={18} /> },
        { value: 'bot-dev', label: 'klaus 开发 bot', leading: <BotAvatar tone="moss" glyph="code" size={18} /> },
      ]}
      onChange={() => {}}
    />,
  )
  expect(responderHtml).not.toContain('<select')
  expect(responderHtml).toContain('class="kls-select kls-select-block"')
  expect(responderHtml).toContain('id="ch-responder-feishu"')
  expect(responderHtml).toContain('data-bot-avatar-custom="true"')
  expect(responderHtml).toContain('默认助手（不指定特定 Bot）')
  expect(responderHtml).toContain('klaus 开发 bot')

  const botsDir = fileURLToPath(new URL('.', import.meta.url))
  const pageDirs = [
    botsDir,
    join(botsDir, '..', 'channels'),
    join(botsDir, '..', 'settings'),
    join(botsDir, '..', 'mcp'),
    join(botsDir, '..', 'team-collaboration'),
  ]
  for (const dir of pageDirs) {
    const tsxFiles = readdirSync(dir).filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))
    expect(tsxFiles.length).toBeGreaterThan(0)
    for (const file of tsxFiles) {
      const source = readFileSync(join(dir, file), 'utf8')
      expect(source).not.toMatch(/<select\b/)
    }
  }
  for (const relPath of [
    join(botsDir, '..', '..', 'chat', 'transcript', 'approval-cards.tsx'),
    join(botsDir, '..', '..', 'chat', 'spec-document-panel.ts'),
  ]) {
    expect(readFileSync(relPath, 'utf8')).not.toMatch(/<select\b/)
  }
})

test('fresh Home Chat reset, rate-limit waiting cards, Nightly Memory Tidy-Up panel, tidy-up internal session filter, and zero hover tooltips hold across pages/bots', async () => {
  const ensureCalls: Array<{ id: string; reset?: boolean; forgetWork?: boolean }> = []
  const writeMemoryCalls: Array<Record<string, unknown>> = []
  const openedSessions: string[] = []

  const win = window as any
  const prevKlaus = win.klaus
  const prevOpen = win.klausOpenBotChatSession
  win.klausOpenBotChatSession = (sid: string) => { openedSessions.push(sid) }
  win.klaus = {
    ...prevKlaus,
    bots: {
      ...(prevKlaus?.bots ?? {}),
      list: async () => getBotsState(),
      ensureHomeSession: async (args: { id: string; reset?: boolean; forgetWork?: boolean }) => {
        ensureCalls.push(args)
        return {
          bot: getBotsState().bots[0],
          sessionId: args.reset ? 'bot-home-fresh-2' : 'bot-home-default',
          previousSessionId: 'bot-home-default',
        }
      },
      readMemory: async () => ({
        botId: 'default',
        soulMarkdown: '',
        memoryMarkdown: '# Index\n- Initial note\n',
        soulPath: '/tmp/SOUL.md',
        memoryPath: '/tmp/MEMORY.md',
      }),
      writeMemory: async (args: Record<string, unknown>) => {
        writeMemoryCalls.push(args)
        return {
          botId: 'default',
          soulMarkdown: '',
          memoryMarkdown: '# Index\n- Consolidated note\n',
          soulPath: '/tmp/SOUL.md',
          memoryPath: '/tmp/MEMORY.md',
          tidyUp: {
            running: false,
            lastTidiedAt: Date.now(),
            nextAt: null,
            error: null,
            lastSummary: {
              at: Date.now(),
              addedCount: 1,
              archivedCount: 0,
              filedTopics: ['release-gate.md'],
            },
          },
        }
      },
      activity: async () => ({
        botId: 'default',
        paused: false,
        items: [
          {
            id: 'item-rl-1',
            botId: 'default',
            title: '重构结算服务',
            summary: '额度或速率受限（预计 15:30 恢复）',
            status: 'waiting' as const,
            question: null,
            snoozedUntil: null,
            linkedSessionIds: ['worker-rl-1'],
            linkedAutomationIds: [],
            notes: [],
            createdAt: 10,
            updatedAt: 99,
          },
        ],
        automations: [],
        channels: [],
        connectors: [],
        channelSessions: [],
        upNext: {
          items: [],
          state: { running: false, seenAt: 0, nextAt: null, error: null },
        },
        tidyUp: {
          running: false,
          lastTidiedAt: Date.now() - 120_000,
          nextAt: null,
          error: null,
          lastSummary: {
            at: Date.now() - 120_000,
            addedCount: 3,
            archivedCount: 1,
            filedTopics: [],
          },
        },
      }),
    },
  }

  try {
    await openBotHomeChat('default')
    const freshSid = await resetBotHomeChat('default')
    expect(freshSid).toBe('bot-home-fresh-2')
    expect(ensureCalls.some(c => c.id === 'default' && c.reset === true)).toBe(true)
    expect(openedSessions).toContain('bot-home-fresh-2')

    // Internal session filter treats `botRole: 'tidy-up'` as internal.
    expect(isInternalBotMemberOrLookSession('temp-tidy-1', { botRole: 'tidy-up' })).toBe(true)

    // Rate-limited Worker (`status: 'waiting'`) shows `等待中` + reset clock on inline card, static HTML card, and right-panel Chats directory!
    syncBotSessionsProjection({
      dispatched: [
        {
          id: 'worker-rl-1',
          botId: 'default',
          botName: '开发 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          title: '重构结算服务',
          projectName: 'klaus',
          workdir: '/workspace/klaus',
          gitBranch: 'feat/billing',
          isWorktree: true,
          updatedAt: Date.now(),
          working: false,
          waiting: false,
          waitingKind: null,
          unread: false,
        },
      ],
      homeStatus: {},
      currentSessionId: 'bot-home-default',
    })

    const inlineHtml = renderToStaticMarkup(<BotInlineDispatchedCard threadId="worker-rl-1" botSessionId="bot-home-default" />)
    expect(inlineHtml).toContain('等待中')
    expect(inlineHtml).toContain('额度或速率受限（预计 15:30 恢复）')

    const staticListHtml = renderBotCreatedThreadListHtml(['worker-rl-1'])
    expect(staticListHtml).toContain('等待中')
    expect(staticListHtml).toContain('额度或速率受限（预计 15:30 恢复）')

    syncBotPanelSurfaceState('bot-chats', true)
    const chatsPanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(chatsPanelHtml).toContain('等待中')
    expect(chatsPanelHtml).toContain('额度或速率受限（预计 15:30 恢复）')

    // Persona & Memory tab renders Nightly Memory Tidy-Up section with custom DropdownSelect + Tidy Now trigger.
    syncBotPanelSurfaceState('bot-persona', true)
    const personaPanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(personaPanelHtml).toContain('夜间记忆自动整理')
    expect(personaPanelHtml).toContain('id="bots-tidy-cadence-trigger"')
    expect(personaPanelHtml).toContain('立即整理')
    expect(personaPanelHtml).toContain('+3 / -1 行')

    const tidySnapshot = await triggerBotMemoryTidyNow('default')
    expect(writeMemoryCalls.some(c => c.id === 'default' && c.action === 'tidy-now')).toBe(true)
    expect(tidySnapshot?.memoryMarkdown).toContain('Consolidated note')

    // Frontend Interaction Policy: zero `title=` or `data-klaus-tip` hover tooltips in `pages/bots/*.tsx`.
    const botsDir = fileURLToPath(new URL('.', import.meta.url))
    for (const file of readdirSync(botsDir).filter(f => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))) {
      const src = readFileSync(join(botsDir, file), 'utf8')
      expect(src).not.toMatch(/\bdata-klaus-tip=/)
      expect(src).not.toMatch(/<(?:button|span|div|label|a)\b[^>]*\btitle=/)
    }
  } finally {
    win.klaus = prevKlaus
    win.klausOpenBotChatSession = prevOpen
    syncBotSessionsProjection({ dispatched: [], homeStatus: {}, currentSessionId: null })
  }
})

