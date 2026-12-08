import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  detectActiveBotGroupMentionQuery,
  isStreamingPassPrefix,
  layoutBotGroupFaceCluster,
  parseBotGroupMentions,
  previewBotGroupDraftAudience,
} from '../../../../shared/bots'
import { bindApprovalPromptsBridge } from '../../chat/approval-prompts-bridge'
import { botsEn, botsZh } from '../../i18n/bots-messages'
import { icon } from '../../icons/registry'
import { DropdownSelect } from '../../components/DropdownSelect'
import { BotAppearancePicker, BotGroupAvatarPicker } from './BotAppearancePicker'
import { BotAvatar, BotGroupAvatar, BotNeutralOptionAvatar } from './BotAvatar'
import { BotGroupCreateView, BotGroupRoomStage, resolveBotGroupMentionTokens } from './BotGroupRoom'
import { BotInlineDispatchedCard, renderBotCreatedThreadListHtml } from './BotsPage'
import { BotRightPanel } from './BotRightPanel'
import {
  applyBotGroupsSnapshot,
  applyBotsSnapshot,
  botGroupScopeId,
  computeGroupWaitingCount,
  confirmAndDeleteBot,
  confirmAndDissolveBotGroup,
  getBotGroupDraft,
  getBotsState,
  handleBotGroupPushEvent,
  isBotHomeSession,
  isInternalBotMemberOrLookSession,
  openBotGroupRoom,
  openBotHomeChat,
  parseBotGroupScopeId,
  pickNextAttentionGroupId,
  resetBotHomeChat,
  setBotGroupDraft,
  syncBotPanelSurfaceState,
  syncBotSessionsProjection,
  syncBotsRailSection,
  triggerBotMemoryTidyNow,
} from './store'
import {
  BotsSecondaryPane,
  parseBotsSidebarSectionsCollapse,
} from '../../chat/sidebar/secondary-module-panes'
import { syncBotsProjectionOnly } from '../../chat/sidebar/module-sessions-bridge'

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

  const sampleGroupAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCpA/9t6R8tAAAAAElFTkSuQmCC'
  const groupCustomHtml = renderToStaticMarkup(
    <BotGroupAvatar
      size={32}
      avatarUrl={sampleGroupAvatar}
      members={[
        { tone: 'aurora', glyph: 'pen' },
        { tone: 'moss', glyph: 'ops' },
      ]}
    />,
  )
  expect(groupCustomHtml).toContain('data-group-custom-avatar="true"')
  expect(groupCustomHtml).toContain(`src="${sampleGroupAvatar}"`)
  expect(groupCustomHtml).not.toContain('data-group-slot-custom="true"')

  const groupPickerEmptyHtml = renderToStaticMarkup(
    <BotGroupAvatarPicker
      members={[
        { tone: 'aurora', glyph: 'pen' },
        { tone: 'moss', glyph: 'ops' },
      ]}
      avatarDataUrl={null}
      onAvatarChange={() => {}}
    />,
  )
  expect(groupPickerEmptyHtml).toContain('data-bot-group-avatar-picker="true"')
  expect(groupPickerEmptyHtml).toContain('data-bot-group-avatar-file-input="true"')
  expect(groupPickerEmptyHtml).toContain('上传头像')

  const groupPickerActiveHtml = renderToStaticMarkup(
    <BotGroupAvatarPicker
      members={[
        { tone: 'aurora', glyph: 'pen' },
        { tone: 'moss', glyph: 'ops' },
      ]}
      avatarDataUrl={sampleGroupAvatar}
      onAvatarChange={() => {}}
    />,
  )
  expect(groupPickerActiveHtml).toContain('更换图片')
  expect(groupPickerActiveHtml).toContain('调整裁切')
  expect(groupPickerActiveHtml).toContain('恢复拼贴头像')
  expect(groupPickerActiveHtml).toContain(`src="${sampleGroupAvatar}"`)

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

  // Custom group avatar renders across sidebar, empty group stage, group create page, and right panel settings.
  const currentGroup = getBotsState().groups.find(g => g.id === 'grp-empty')!
  const freshEmptyGroup = {
    ...currentGroup,
    id: 'grp-custom-avatar',
    avatarFile: 'avatar.png' as const,
    avatarDataUrl: sampleGroupAvatar,
  }
  applyBotGroupsSnapshot({
    order: [...getBotsState().groupOrder, 'grp-custom-avatar'],
    groups: [
      ...getBotsState().groups.map(g => (
        g.id === 'grp-empty'
          ? { ...currentGroup, avatarFile: 'avatar.png' as const, avatarDataUrl: sampleGroupAvatar }
          : g
      )),
      freshEmptyGroup,
    ],
  })
  const sidebarWithGroupAvatarHtml = renderToStaticMarkup(<BotsSecondaryPane />)
  expect(sidebarWithGroupAvatarHtml).toContain('data-group-custom-avatar="true"')
  expect(sidebarWithGroupAvatarHtml).toContain(`src="${sampleGroupAvatar}"`)

  await openBotGroupRoom('grp-custom-avatar')
  const stageWithGroupAvatarHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(stageWithGroupAvatarHtml).toContain('data-group-custom-avatar="true"')
  expect(stageWithGroupAvatarHtml).toContain(`src="${sampleGroupAvatar}"`)

  syncBotPanelSurfaceState('bot-persona', true)
  const rightPanelGroupSettingsHtml = renderToStaticMarkup(<BotRightPanel />)
  expect(rightPanelGroupSettingsHtml).toContain('data-bot-group-appearance-toggle="true"')
  expect(rightPanelGroupSettingsHtml).toContain('data-group-custom-avatar="true"')
  expect(rightPanelGroupSettingsHtml).toContain(`src="${sampleGroupAvatar}"`)

  await openBotGroupRoom('grp-empty')

  const createGroupHtml = renderToStaticMarkup(<BotGroupCreateView />)
  expect(createGroupHtml).toContain('data-bot-group-appearance-toggle="true"')
  expect(createGroupHtml).toContain('群聊头像')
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

    // Ledger tab renders a read-only status badge with only mark-done and delete actions (no status dropdown).
    syncBotPanelSurfaceState('bot-home', true)
    const homePanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(homePanelHtml).toContain('data-item-status="waiting"')
    expect(homePanelHtml).toContain('等待中')
    expect(homePanelHtml).toContain('aria-label="标记完成"')
    expect(homePanelHtml).toContain('aria-label="删除事项"')
    expect(homePanelHtml).not.toContain('aria-haspopup="listbox"')

    syncBotPanelSurfaceState('bot-chats', true)
    const chatsPanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(chatsPanelHtml).toContain('等待中')
    expect(chatsPanelHtml).toContain('额度或速率受限（预计 15:30 恢复）')

    // Configuration tab renders Nightly Memory Tidy-Up section with custom DropdownSelect + Tidy Now trigger.
    expect(botsZh.bots_panel_tab_persona).toBe('配置')
    expect(botsEn.bots_panel_tab_persona).toBe('Configuration')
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

test('parseBotGroupMentions, detectActiveBotGroupMentionQuery, isStreamingPassPrefix, and previewBotGroupDraftAudience handle CJK adjacency, multi-word Bot names, and streaming pass suppression', () => {
  const members = [
    { id: 'default', name: '默认 Bot' },
    { id: 'dev', name: 'klaus 开发 bot' },
    { id: 'ops', name: 'OpsBot' },
  ]

  const parsed = parseBotGroupMentions(
    '请@默认 Bot看看 user@example.com 和 /pkg/@OpsBot，然后@klaus 开发 bot帮忙排查@OpsBot确认',
    members,
  )
  expect(parsed.everyone).toBe(false)
  expect(parsed.mentionedIds).toEqual(['default', 'dev', 'ops'])

  const broadcast = parseBotGroupMentions('辛苦＠所有人同步一下状态', members)
  expect(broadcast.everyone).toBe(true)

  const midMultiWord = '@klaus '
  expect(detectActiveBotGroupMentionQuery(midMultiWord, midMultiWord.length, members)).toEqual({
    start: 0,
    end: midMultiWord.length,
    query: 'klaus ',
  })
  const afterComplete = '@klaus 开发 bot 帮我检查'
  expect(detectActiveBotGroupMentionQuery(afterComplete, '@klaus 开发 bot '.length, members)).toBeNull()
  expect(detectActiveBotGroupMentionQuery(afterComplete, afterComplete.length, members)).toBeNull()

  expect(isStreamingPassPrefix('(')).toBe(true)
  expect(isStreamingPassPrefix('(pa')).toBe(true)
  expect(isStreamingPassPrefix('[PASS]')).toBe(true)
  expect(isStreamingPassPrefix('no_rep')).toBe(true)
  expect(isStreamingPassPrefix('(pass) 补充说明')).toBe(false)
  expect(isStreamingPassPrefix('正在检查仓库状态')).toBe(false)

  const mentionsGroup = {
    members: members.map(m => ({ botId: m.id, sessionId: `s-${m.id}`, joinedAt: 1 })),
    replyMode: { kind: 'mentions' as const },
  }
  expect(previewBotGroupDraftAudience('普通发言无点名', mentionsGroup, members)).toEqual({ kind: 'none' })
  expect(previewBotGroupDraftAudience('交给@klaus 开发 bot跟进', mentionsGroup, members)).toEqual({
    kind: 'mentioned',
    botIds: ['dev'],
  })
  expect(previewBotGroupDraftAudience('@所有人 集合', mentionsGroup, members)).toEqual({ kind: 'everyone' })
})

test('group room renders tool activity trail, retry & resume actions, per-group drafts, waiting priority badges, and approval dock header', async () => {
  syncBotsRailSection('bots')
  applyBotGroupsSnapshot({
    order: ['grp-alpha', 'grp-beta'],
    groups: [
      {
        id: 'grp-alpha',
        name: '核心研发群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'ga-s-1', lastSeenSequence: 1, joinedAt: 1 },
          { botId: 'bot-video', sessionId: 'ga-s-2', lastSeenSequence: 1, joinedAt: 1 },
        ],
        replyMode: { kind: 'mentions' },
        createdAt: 10,
        updatedAt: 50,
        lastMessagePreview: '等待确认',
        lastSpeakerName: '开发 Bot',
        unreadCount: 0,
        revision: 2,
        workingBotIds: ['default'],
        memberSnapshots: [
          { botId: 'default', name: '开发 Bot', tone: 'cobalt', glyph: 'code', description: '', paused: false },
          { botId: 'bot-video', name: '剪辑 Bot', tone: 'ember', glyph: 'video', description: '', paused: true },
        ],
      },
      {
        id: 'grp-beta',
        name: '内容制作群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'gb-s-1', lastSeenSequence: 0, joinedAt: 1 },
          { botId: 'bot-ops', sessionId: 'gb-s-2', lastSeenSequence: 0, joinedAt: 1 },
        ],
        replyMode: { kind: 'all' },
        createdAt: 12,
        updatedAt: 40,
        lastMessagePreview: '已就绪',
        lastSpeakerName: '运维 Bot',
        unreadCount: 3,
        revision: 1,
        workingBotIds: [],
        memberSnapshots: [
          { botId: 'default', name: '开发 Bot', tone: 'cobalt', glyph: 'code', description: '', paused: false },
          { botId: 'bot-ops', name: '运维 Bot', tone: 'moss', glyph: 'ops', description: '', paused: false },
        ],
      },
    ],
  })

  setBotGroupDraft('grp-alpha', { text: '@开发 Bot 检查权限', attachments: [{ path: '/tmp/spec.md', name: 'spec.md' }] })
  setBotGroupDraft('grp-beta', { text: '另一群的草稿', attachments: [] })
  expect(getBotGroupDraft('grp-alpha').text).toBe('@开发 Bot 检查权限')
  expect(getBotGroupDraft('grp-beta').text).toBe('另一群的草稿')

  syncBotSessionsProjection({
    dispatched: [],
    homeStatus: {
      'ga-s-1': { working: true, waiting: true, unread: false, updatedAt: 50 },
    },
    currentSessionId: null,
  })
  expect(computeGroupWaitingCount(getBotsState().groups[0]!, getBotsState())).toBe(1)
  expect(pickNextAttentionGroupId(null, getBotsState())).toBe('grp-alpha')
  expect(pickNextAttentionGroupId('grp-alpha', getBotsState())).toBe('grp-beta')

  bindApprovalPromptsBridge({
    listForSessions: sids =>
      sids.includes('ga-s-1')
        ? [{
            kind: 'permission',
            sessionId: 'ga-s-1',
            startedAt: 1000,
            req: { requestId: 'perm-1', sessionId: 'ga-s-1', toolName: 'bash', prompt: 'Run test suite' },
          }]
        : [],
  })

  await openBotGroupRoom('grp-alpha')
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: 'grp-alpha',
    group: getBotsState().groups[0]!,
    message: {
      id: 'msg-act-1',
      groupId: 'grp-alpha',
      sequence: 1,
      rootSequence: 1,
      author: { kind: 'user' },
      text: '@开发 Bot @剪辑 Bot 跑一下构建',
      attachments: ['/tmp/report.pdf'],
      createdAt: 300,
      turns: [
        {
          turnId: 'turn-act-dev',
          botId: 'default',
          botName: '开发 Bot',
          botTone: 'cobalt',
          botGlyph: 'code',
          sessionId: 'ga-s-1',
          round: 0,
          status: 'error',
          text: '',
          error: 'Build timed out',
          createdThreadIds: [],
          activities: [
            { id: 'a1', toolName: 'list_projects', label: '查看项目列表', status: 'done', startedAt: 301, finishedAt: 302 },
            { id: 'a2', toolName: 'bash', label: '执行命令', status: 'error', startedAt: 303, finishedAt: 305 },
          ],
          startedAt: 300,
          finishedAt: 305,
        },
        {
          turnId: 'turn-act-video',
          botId: 'bot-video',
          botName: '剪辑 Bot',
          botTone: 'ember',
          botGlyph: 'video',
          sessionId: 'ga-s-2',
          round: 0,
          status: 'paused',
          text: '',
          createdThreadIds: [],
          startedAt: 300,
          finishedAt: 300,
        },
      ],
    },
  })

  const stageHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(stageHtml).toContain('data-group-approval-dock="grp-alpha"')
  expect(stageHtml).toContain('@开发 Bot 等你确认')
  expect(stageHtml).toContain('data-group-turn-activities="2"')
  expect(stageHtml).toContain('已执行 2 步操作')
  expect(stageHtml).toContain('data-group-turn-retry="turn-act-dev"')
  expect(stageHtml).toContain('report.pdf')
  expect(stageHtml).toContain('spec.md')
  expect(stageHtml).not.toContain('data-group-audience-preview')
  expect(stageHtml).not.toContain('将由 开发 Bot 接话')
  expect(stageHtml).toContain('data-group-send-mode="running-submit"')
  expect(stageHtml).toContain('aria-label="排队"')

  // When idle with empty draft and the latest message ended in error/stopped, composer offers Continue mode matching #send.
  applyBotGroupsSnapshot({
    order: ['grp-alpha', 'grp-beta'],
    groups: [
      { ...getBotsState().groups[0]!, workingBotIds: [] },
      getBotsState().groups[1]!,
    ],
  })
  setBotGroupDraft('grp-alpha', { text: '', attachments: [] })
  const continueStageHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  expect(continueStageHtml).toContain('data-group-send-mode="continue"')
  expect(continueStageHtml).toContain('aria-label="继续"')
  expect(continueStageHtml).toContain('icon-continue')

  bindApprovalPromptsBridge(null)
  syncBotSessionsProjection({ dispatched: [], homeStatus: {}, currentSessionId: null })
  setBotGroupDraft('grp-alpha', { text: '', attachments: [] })
  setBotGroupDraft('grp-beta', { text: '', attachments: [] })
})

test('BotGroupCreateView defaults to first Bot as lead responder and BotGroupRoomStage renders concurrent streaming bubbles while hiding passed turns', async () => {
  syncBotsRailSection('bots')
  applyBotsSnapshot({
    seededDefault: true,
    order: ['default', 'bot-video', 'bot-ops'],
    bots: [
      {
        id: 'default',
        name: '默认 Bot',
        glyph: 'bot',
        tone: 'cobalt',
        description: '日常统筹主理',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-default',
        botDir: '/tmp/bots/default',
        memoryPath: '/tmp/bots/default/MEMORY.md',
        soulMarkdown: '',
        createdAt: 1,
        updatedAt: 10,
      },
      {
        id: 'bot-video',
        name: '视频剪辑 Bot',
        glyph: 'video',
        tone: 'ember',
        description: '剪辑与字幕',
        skills: [],
        autonomy: 'auto',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-video',
        botDir: '/tmp/bots/video',
        memoryPath: '/tmp/bots/video/MEMORY.md',
        soulMarkdown: '',
        createdAt: 2,
        updatedAt: 20,
      },
      {
        id: 'bot-ops',
        name: '运维 Bot',
        glyph: 'ops',
        tone: 'moss',
        description: '部署监控',
        skills: [],
        autonomy: 'ask',
        paused: false,
        boundChannels: [],
        disabledConnectors: [],
        lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
        homeSessionId: 'home-ops',
        botDir: '/tmp/bots/ops',
        memoryPath: '/tmp/bots/ops/MEMORY.md',
        soulMarkdown: '',
        createdAt: 3,
        updatedAt: 30,
      },
    ],
  })

  const createHtml = renderToStaticMarkup(<BotGroupCreateView />)
  expect(createHtml).toContain('id="bots-create-group-reply-mode"')
  expect(createHtml).toContain('id="bots-create-group-lead-bot"')
  expect(createHtml).toContain('data-active-reply-mode="bot"')
  expect(createHtml).toContain('指定主接待先接话')

  applyBotGroupsSnapshot({
    order: ['grp-wave'],
    groups: [
      {
        id: 'grp-wave',
        name: '并发协作群',
        customName: true,
        description: '',
        members: [
          { botId: 'default', sessionId: 'gw-1', joinedAt: 1 },
          { botId: 'bot-video', sessionId: 'gw-2', joinedAt: 1 },
          { botId: 'bot-ops', sessionId: 'gw-3', joinedAt: 1 },
        ],
        replyMode: { kind: 'bot', botId: 'default' },
        createdAt: 10,
        updatedAt: 90,
        lastMessagePreview: '',
        lastSpeakerName: null,
        unreadCount: 0,
        revision: 1,
        workingBotIds: ['default', 'bot-video'],
        memberSnapshots: [
          { botId: 'default', name: '默认 Bot', tone: 'cobalt', glyph: 'bot', description: '', paused: false },
          { botId: 'bot-video', name: '视频剪辑 Bot', tone: 'ember', glyph: 'video', description: '', paused: false },
          { botId: 'bot-ops', name: '运维 Bot', tone: 'moss', glyph: 'ops', description: '', paused: false },
        ],
      },
    ],
  })
  await openBotGroupRoom('grp-wave')
  handleBotGroupPushEvent({
    type: 'room-updated',
    groupId: 'grp-wave',
    group: getBotsState().groups[0]!,
    message: {
      id: 'msg-wave-1',
      groupId: 'grp-wave',
      sequence: 1,
      rootSequence: 1,
      author: { kind: 'user' },
      text: '@所有人 同步一下各自手头的工作',
      createdAt: 500,
      turns: [
        {
          turnId: 'tw-1',
          botId: 'default',
          botName: '默认 Bot',
          botTone: 'cobalt',
          botGlyph: 'bot',
          sessionId: 'gw-1',
          round: 0,
          status: 'streaming',
          text: '正在汇总本周产品排期…',
          createdThreadIds: [],
          startedAt: 500,
        },
        {
          turnId: 'tw-2',
          botId: 'bot-video',
          botName: '视频剪辑 Bot',
          botTone: 'ember',
          botGlyph: 'video',
          sessionId: 'gw-2',
          round: 0,
          status: 'streaming',
          text: '(pa',
          createdThreadIds: [],
          startedAt: 500,
        },
        {
          turnId: 'tw-3',
          botId: 'bot-ops',
          botName: '运维 Bot',
          botTone: 'moss',
          botGlyph: 'ops',
          sessionId: 'gw-3',
          round: 0,
          status: 'passed',
          text: '',
          createdThreadIds: [],
          startedAt: 500,
          finishedAt: 501,
        },
      ],
    },
  })

  const roomHtml = renderToStaticMarkup(<BotGroupRoomStage />)
  // Both active Wave-0 Bots render simultaneously, `(pa` partial pass prefix is hidden behind thinking state,
  // and settled `passed` turn renders nothing at all!
  expect(roomHtml).toContain('data-group-turn-id="tw-1"')
  expect(roomHtml).toContain('正在汇总本周产品排期…')
  expect(roomHtml).toContain('data-group-turn-id="tw-2"')
  expect(roomHtml).not.toContain('(pa')
  expect(roomHtml).not.toContain('data-group-turn-id="tw-3"')
})

test('Bot delete and group dissolve move consequence copy out of BotRightPanel into klausDialog.confirm', async () => {
  expect(Object.keys(botsEn).sort()).toEqual(Object.keys(botsZh).sort())

  const win = window as any
  const prevKlaus = win.klaus
  const prevDialog = win.klausDialog
  const prevToast = win.showToast
  const prevSessionId = win.currentSessionId
  const prevLang = win.currentLang

  const deletedBots: string[] = []
  const deletedGroups: string[] = []
  const toasts: string[] = []
  const confirmPayloads: Array<Record<string, any>> = []
  let shouldFailDelete = false
  let dialogDecision = false

  win.currentLang = 'zh'
  win.showToast = (msg: string) => { toasts.push(msg) }
  win.klaus = {
    ...prevKlaus,
    bots: {
      ...(prevKlaus?.bots ?? {}),
      delete: async ({ id }: { id: string }) => {
        if (shouldFailDelete) throw new Error('Delete failed on disk')
        deletedBots.push(id)
        const remaining = getBotsState().bots.filter(b => b.id !== id)
        return { seededDefault: true, order: remaining.map(b => b.id), bots: remaining }
      },
      deleteGroup: async ({ id }: { id: string }) => {
        deletedGroups.push(id)
        const remaining = getBotsState().groups.filter(g => g.id !== id)
        return { order: remaining.map(g => g.id), groups: remaining }
      },
      listGroups: async () => ({ order: getBotsState().groups.map(g => g.id), groups: getBotsState().groups }),
      ensureHomeSession: async ({ id }: { id: string }) => ({ sessionId: `home-${id}` }),
    },
  }
  win.klausDialog = {
    confirm: async (opts: Record<string, any>) => {
      confirmPayloads.push(opts)
      if (!dialogDecision) return false
      const ok = await opts.onConfirm?.('', false)
      return Boolean(ok)
    },
  }

  try {
    await openBotHomeChat('default')
    win.currentSessionId = 'home-default'
    syncBotPanelSurfaceState('bot-persona', true)
    const botConfigHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(botConfigHtml).toContain('data-bot-delete="default"')
    expect(botConfigHtml).toContain(botsZh.bots_settings_delete_btn)
    expect(botConfigHtml).not.toContain(botsZh.bots_settings_save)
    expect(botConfigHtml).not.toContain(botsZh.bots_settings_delete_desc)

    // Cancel keeps the Bot untouched.
    dialogDecision = false
    expect(await confirmAndDeleteBot({ id: 'bot-ops', name: '运维 Bot' })).toBe(false)
    expect(deletedBots).toEqual([])
    expect(confirmPayloads[0]?.title).toBe('删除「运维 Bot」？')
    expect(confirmPayloads[0]?.message).toBe(botsZh.bots_settings_delete_desc)
    expect(confirmPayloads[0]?.confirmText).toBe('删除 Bot')
    expect(confirmPayloads[0]?.danger).toBe(true)

    // Failure inside onConfirm surfaces toast and keeps dialog unresolved (`false`).
    dialogDecision = true
    shouldFailDelete = true
    expect(await confirmAndDeleteBot({ id: 'bot-ops', name: '运维 Bot' })).toBe(false)
    expect(toasts).toEqual(['Delete failed on disk'])
    expect(deletedBots).toEqual([])

    // Confirm deletes once without duplicate invocation.
    shouldFailDelete = false
    expect(await confirmAndDeleteBot({ id: 'bot-ops', name: '运维 Bot' })).toBe(true)
    expect(deletedBots).toEqual(['bot-ops'])

    // Group settings tab also omits inline consequence block and routes dissolve through klausDialog.confirm.
    await openBotGroupRoom('grp-wave')
    syncBotPanelSurfaceState('bot-persona', true)
    const groupConfigHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(groupConfigHtml).toContain('data-bot-group-dissolve="grp-wave"')
    expect(groupConfigHtml).toContain(botsZh.bots_group_dissolve)
    expect(groupConfigHtml).not.toContain(botsZh.bots_settings_save)
    expect(groupConfigHtml).not.toContain(botsZh.bots_group_dissolve_desc)

    confirmPayloads.length = 0
    expect(await confirmAndDissolveBotGroup({ id: 'grp-wave', name: '并发协作群' })).toBe(true)
    expect(confirmPayloads[0]?.title).toBe('解散「并发协作群」？')
    expect(confirmPayloads[0]?.message).toBe(botsZh.bots_group_dissolve_desc)
    expect(confirmPayloads[0]?.confirmText).toBe('解散群聊')
    expect(confirmPayloads[0]?.danger).toBe(true)
    expect(deletedGroups).toEqual(['grp-wave'])
  } finally {
    win.klaus = prevKlaus
    win.klausDialog = prevDialog
    win.showToast = prevToast
    win.currentSessionId = prevSessionId
    win.currentLang = prevLang
  }
})

test('group composer aligns with single-Bot / session composer chrome, mention tokens, attachment cards, and send/stop modes while omitting model/permission/context controls', async () => {
  const win = window as any
  const prevLang = win.currentLang
  win.currentLang = 'zh'
  try {
    const fakeDoc = {
      createElement(tag: string) {
        const attrs: Record<string, string> = {}
        const children: any[] = []
        return {
          tagName: tag.toUpperCase(),
          className: '',
          textContent: '',
          innerHTML: '',
          src: '',
          alt: '',
          style: {} as Record<string, string>,
          dataset: {} as Record<string, string>,
          setAttribute(k: string, v: string) { attrs[k] = v },
          getAttribute(k: string) { return attrs[k] ?? null },
          appendChild(child: any) { children.push(child); return child },
          append(...nodes: any[]) { children.push(...nodes) },
          addEventListener() {},
          children,
        }
      },
    } as unknown as Document

    const members = [
      { botId: 'default', name: '默认 Bot', tone: 'cobalt' as const, glyph: 'bot' as const, description: '', paused: false },
      { botId: 'bot-pro', name: '默认 Bot Pro', tone: 'aurora' as const, glyph: 'code' as const, avatarDataUrl: 'data:image/png;base64,iVBORw0KGgo=', description: '', paused: false },
      { botId: 'bot-ops', name: '运维 Bot', tone: 'moss' as const, glyph: 'ops' as const, description: '', paused: false },
    ]

    const tokens = resolveBotGroupMentionTokens(
      '@所有人 请@默认 Bot Pro 和 @默认 Bot 一起排查 user@默认 Bot 不算',
      members,
      '所有人',
      fakeDoc,
    )
    expect(tokens.map(tok => ({ value: tok.value, id: (tok.data as any)?.id }))).toEqual([
      { value: '@所有人', id: '__everyone__' },
      { value: '@默认 Bot Pro', id: 'bot-pro' },
      { value: '@默认 Bot', id: 'default' },
    ])
    expect(tokens[0]?.element.className).toContain('slash-token composer-reference-token is-bot-reference')
    expect((tokens[1]?.element as any).children[0]?.children[0]?.tagName).toBe('IMG')

    applyBotGroupsSnapshot({
      order: ['grp-composer'],
      groups: [
        {
          id: 'grp-composer',
          name: '统一输入群',
          customName: true,
          description: '',
          members: [
            { botId: 'default', sessionId: 'gc-1', joinedAt: 1 },
            { botId: 'bot-ops', sessionId: 'gc-2', joinedAt: 1 },
          ],
          replyMode: { kind: 'bot', botId: 'default' },
          createdAt: 10,
          updatedAt: 100,
          lastMessagePreview: '',
          lastSpeakerName: null,
          unreadCount: 0,
          revision: 1,
          workingBotIds: [],
          memberSnapshots: [members[0]!, members[2]!],
        },
      ],
    })
    await openBotGroupRoom('grp-composer')
    setBotGroupDraft('grp-composer', { text: '', attachments: [] })

    const idleHtml = renderToStaticMarkup(<BotGroupRoomStage />)
    expect(idleHtml).toContain('data-bot-group-composer-card="grp-composer"')
    expect(idleHtml).toContain('data-voice-surface="bot-group"')
    expect(idleHtml).toContain('data-bot-group-composer-input="1"')
    expect(idleHtml).toContain('data-voice-live=""')
    expect(idleHtml).toContain('aria-label="添加照片和文件"')
    expect(idleHtml).toContain('kls-select--flat')
    expect(idleHtml).not.toContain('kls-select--xs')
    expect(idleHtml).not.toContain('data-group-audience-preview')
    expect(idleHtml).not.toContain('将由 默认 Bot 接话')
    expect(idleHtml).toContain('data-voice-state="idle"')
    expect(idleHtml).toContain('data-group-send-mode="send"')
    // Excluded controls: no model selector, permission selector, or context usage row.
    expect(idleHtml).not.toContain('main-model-select')
    expect(idleHtml).not.toContain('permission-select')
    expect(idleHtml).not.toContain('ctx-usage-chip')
    expect(idleHtml).not.toContain('composer-context-row')

    // Attachment preview cards use shared composer card classes.
    setBotGroupDraft('grp-composer', {
      text: '@默认 Bot 看看这三个附件',
      attachments: [
        { path: '/tmp/shot.png', name: 'shot.png', previewUrl: 'klaus-media://shot.png', isImage: true, kind: 'file' },
        { path: '/tmp/spec.pdf', name: 'spec.pdf', isImage: false, size: 2048, kind: 'file' },
        { path: '/tmp/pasted.txt', name: 'pasted.txt', kind: 'pasted-text', pastedPreview: 'Large log snippet', characterCount: 6200 },
      ],
    })
    const draftHtml = renderToStaticMarkup(<BotGroupRoomStage />)
    expect(draftHtml).toContain('class="kls-attach-row')
    expect(draftHtml).toContain('kls-attach-item kls-attach-thumb')
    expect(draftHtml).toContain('class="kls-attach-chip"')
    expect(draftHtml).toContain('data-file-tone="pdf"')
    expect(draftHtml).toContain('class="kls-paste-card"')
    expect(draftHtml).toContain('Large log snippet')

    // Running group switches unified circle button between `stop` (empty draft) and `running-submit` (has draft).
    applyBotGroupsSnapshot({
      order: ['grp-composer'],
      groups: [
        {
          ...getBotsState().groups[0]!,
          workingBotIds: ['default'],
        },
      ],
    })
    setBotGroupDraft('grp-composer', { text: '', attachments: [] })
    const runningStopHtml = renderToStaticMarkup(<BotGroupRoomStage />)
    expect(runningStopHtml).toContain('data-group-send-mode="stop"')
    expect(runningStopHtml).not.toContain('groupStopSquare')

    setBotGroupDraft('grp-composer', { text: '补充一句跟进说明', attachments: [] })
    const runningSubmitHtml = renderToStaticMarkup(<BotGroupRoomStage />)
    expect(runningSubmitHtml).toContain('data-group-send-mode="running-submit"')
  } finally {
    win.currentLang = prevLang
  }
})

test('Bot-bound scheduled run in internal botDir groups under localized Scheduled Runs, routes unread open to Chats tab, and triggers activity refresh on completion', async () => {
  const win = window as any
  const prevLang = win.currentLang
  const prevKlaus = win.klaus
  const prevOpen = win.klausOpenBotChatSession
  const activityCalls: string[] = []
  win.currentLang = 'zh'
  win.klausOpenBotChatSession = () => {}
  win.klaus = {
    ...prevKlaus,
    bots: {
      ...(prevKlaus?.bots ?? {}),
      ensureHomeSession: async () => ({ sessionId: 'home-ops-empty' }),
      activity: async ({ id }: { id: string }) => {
        activityCalls.push(id)
        return {
          botId: id,
          items: [],
          automations: [],
          channels: [],
          connectors: [],
          upNext: { automations: [], snoozedItems: [], lookAround: null, suggestions: [] },
        }
      },
    },
  }

  try {
    applyBotsSnapshot({
      seededDefault: true,
      order: ['bot-27499e7a'],
      bots: [
        {
          id: 'bot-27499e7a',
          name: '运维 Bot',
          glyph: 'ops',
          tone: 'moss',
          description: '集群健康监控',
          skills: [],
          autonomy: 'auto',
          paused: false,
          boundChannels: [],
          disabledConnectors: [],
          lookAround: { on: false, every: 'every-4h', weekdaysOnly: true, focus: '' },
          homeSessionId: null,
          botDir: '/Users/test/.klaus/bots/bot-27499e7a',
          memoryPath: '/Users/test/.klaus/bots/bot-27499e7a/MEMORY.md',
          soulMarkdown: '',
          createdAt: 1,
          updatedAt: 10,
        },
      ],
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    // 1. Automation session running in `botDir` with `hostMetadata.threadSource = 'automation'`
    //    is NOT misclassified as a Bot home session and does NOT leak raw `bot-27499e7a` as `projectName`.
    const patrolSession: any = {
      id: 'patrol-run-1',
      title: '每日服务健康巡检',
      workdir: '/Users/test/.klaus/bots/bot-27499e7a',
      updatedAt: 200,
      hostMetadata: {
        threadSource: 'automation',
        initiatedByBotId: 'bot-27499e7a',
        initiatedByBotName: '运维 Bot',
        automation: { taskId: 'cron-1', taskName: '每日服务健康巡检', runId: 1, triggerType: 'schedule' },
      },
    }
    expect(isBotHomeSession(patrolSession.id, patrolSession)).toBe(false)

    let patrolWorking = true
    let patrolUnread = false
    const projectPatrol = () => {
      syncBotsProjectionOnly({
        sessions: [patrolSession],
        activeSessionId: null,
        sidebarSessionWait: () => ({ count: 0, kind: null, snooze: null }),
        isSidebarSessionWorking: id => id === 'patrol-run-1' && patrolWorking,
        isSidebarSessionCompleteUnread: id => id === 'patrol-run-1' && patrolUnread,
        sessionDisplayTitle: s => s.title || s.id,
        isWorktreeSessionWorkdir: () => false,
      })
    }

    projectPatrol()
    expect(getBotsState().dispatchedSessions[0]?.isAutomation).toBe(true)
    expect(getBotsState().dispatchedSessions[0]?.projectName).toBeNull()

    // 2. Transitioning `patrol-run-1` from working -> completed+unread refreshes Bot activity automatically.
    activityCalls.length = 0
    patrolWorking = false
    patrolUnread = true
    projectPatrol()
    expect(activityCalls).toContain('bot-27499e7a')

    // 3. Clicking the unread Bot (whose unread came from the background scheduled run rather than its empty home chat)
    //    automatically switches the right panel to `bot-chats` and renders localized `定时任务运行记录` instead of `bot-27499e7a`.
    syncBotPanelSurfaceState('bot-home', true)
    await openBotHomeChat('bot-27499e7a')
    expect(getBotsState().panelMode).toBe('bot-chats')

    const rightPanelHtml = renderToStaticMarkup(<BotRightPanel />)
    expect(rightPanelHtml).toContain('定时任务运行记录')
    expect(rightPanelHtml).toContain('每日服务健康巡检')
    expect(rightPanelHtml).not.toContain('>bot-27499e7a<')
  } finally {
    win.currentLang = prevLang
    win.klaus = prevKlaus
    win.klausOpenBotChatSession = prevOpen
    syncBotSessionsProjection({ dispatched: [], homeStatus: {}, currentSessionId: null })
  }
})



