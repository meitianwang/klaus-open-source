import { describe, expect, test } from 'bun:test'
import {
  computeGroupScrollMetrics,
  computeGroupScrollSync,
  resolveBotsRailClickTarget,
} from './group-scroll'

describe('BotGroupRoom scroll synchronization', () => {
  test('entering a group synchronously resets stale stickToBottom=false and scrolls to bottom', () => {
    const result = computeGroupScrollSync({
      enteringGroup: true,
      stickToBottom: false,
      pendingPrependScrollHeight: 400,
      scrollTop: 0,
      scrollHeight: 2400,
      clientHeight: 600,
    })
    expect(result).toEqual({
      nextStickToBottom: true,
      nextScrollTop: 2400,
      consumePrepend: true,
      needsSettlingFrame: true,
    })
  })

  test('entering a group while host is still display:none requests settling frame instead of locking at top', () => {
    const result = computeGroupScrollSync({
      enteringGroup: true,
      stickToBottom: false,
      pendingPrependScrollHeight: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
    })
    expect(result).toEqual({
      nextStickToBottom: true,
      nextScrollTop: null,
      consumePrepend: true,
      needsSettlingFrame: true,
    })
  })

  test('loading earlier messages preserves viewport anchor instead of snapping to bottom', () => {
    const result = computeGroupScrollSync({
      enteringGroup: false,
      stickToBottom: false,
      pendingPrependScrollHeight: 1000,
      scrollTop: 120,
      scrollHeight: 1650,
      clientHeight: 600,
    })
    expect(result).toEqual({
      nextStickToBottom: false,
      nextScrollTop: 770,
      consumePrepend: true,
      needsSettlingFrame: false,
    })
  })

  test('user scrolled up stays unpinned during streaming updates', () => {
    const result = computeGroupScrollSync({
      enteringGroup: false,
      stickToBottom: false,
      pendingPrependScrollHeight: null,
      scrollTop: 180,
      scrollHeight: 2800,
      clientHeight: 600,
    })
    expect(result).toEqual({
      nextStickToBottom: false,
      nextScrollTop: null,
      consumePrepend: false,
      needsSettlingFrame: false,
    })
  })

  test('computeGroupScrollMetrics ignores collapsed zero-height frames', () => {
    expect(computeGroupScrollMetrics({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }).valid).toBe(false)
    expect(computeGroupScrollMetrics({ scrollTop: 1750, scrollHeight: 2400, clientHeight: 600 })).toEqual({
      valid: true,
      stickToBottom: true,
      showJumpBottom: false,
    })
    expect(computeGroupScrollMetrics({ scrollTop: 200, scrollHeight: 2400, clientHeight: 600 })).toEqual({
      valid: true,
      stickToBottom: false,
      showJumpBottom: true,
    })
  })
})

describe('Bots primary rail click target resolution', () => {
  const bots = [{ id: 'bot-a' }, { id: 'bot-b' }]
  const groups = [{ id: 'grp-new' }, { id: 'grp-old' }]

  test('returning to Bots rail restores last active group even when another group or bot has unread badges', () => {
    expect(resolveBotsRailClickTarget({
      alreadyOnBots: false,
      activeTarget: { kind: 'group', groupId: 'grp-new' },
      activeBotId: 'bot-a',
      activeGroupId: 'grp-new',
      bots,
      groups,
      attnGroupId: 'grp-old',
      attnBotId: 'bot-b',
    })).toEqual({ kind: 'group', groupId: 'grp-new' })
  })

  test('returning to Bots rail restores last active individual bot over unrelated unread targets', () => {
    expect(resolveBotsRailClickTarget({
      alreadyOnBots: false,
      activeTarget: { kind: 'bot', botId: 'bot-a' },
      activeBotId: 'bot-a',
      activeGroupId: 'grp-new',
      bots,
      groups,
      attnGroupId: 'grp-old',
      attnBotId: 'bot-b',
    })).toEqual({ kind: 'bot', botId: 'bot-a', openHomeTab: false })
  })

  test('clicking Bots rail while already on Bots cycles to attention group or bot', () => {
    expect(resolveBotsRailClickTarget({
      alreadyOnBots: true,
      activeTarget: { kind: 'group', groupId: 'grp-new' },
      activeBotId: 'bot-a',
      activeGroupId: 'grp-new',
      bots,
      groups,
      attnGroupId: 'grp-old',
      attnBotId: 'bot-b',
    })).toEqual({ kind: 'group', groupId: 'grp-old' })

    expect(resolveBotsRailClickTarget({
      alreadyOnBots: true,
      activeTarget: { kind: 'group', groupId: 'grp-new' },
      activeBotId: 'bot-a',
      activeGroupId: 'grp-new',
      bots,
      groups,
      attnGroupId: null,
      attnBotId: 'bot-b',
    })).toEqual({ kind: 'bot', botId: 'bot-b', openHomeTab: true })
  })
})

describe('openBotGroupRoom reveal-before-emit ordering', () => {
  test('store.ts reveals #bot-group-room-host surface before emitting state to React subscribers', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(new URL('./store.ts', import.meta.url), 'utf8')
    const fnStart = source.indexOf('export async function openBotGroupRoom(')
    expect(fnStart).toBeGreaterThan(-1)
    const slice = source.slice(fnStart, fnStart + 1200)
    const revealIdx = slice.indexOf('klausOpenBotGroupRoomSurface')
    const emitIdx = slice.indexOf('emit()')
    expect(revealIdx).toBeGreaterThan(-1)
    expect(emitIdx).toBeGreaterThan(-1)
    expect(revealIdx).toBeLessThan(emitIdx)
  })
})
