// A scheduled run's trigger message is host-authored: its bubble carries a
// display snapshot with `origin: 'automation'`, and the transcript answers with
// one provenance caption above the bubble. Both the live frame and the replayed
// history carry the same snapshot, so the caption is asserted through the real
// read-only transcript rather than against the helper alone.
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as any).window = {
  addEventListener: () => {}, currentLang: 'en',
  klaus: { media: { url: (p: string) => p } },
}

const { automationMessageLabel, botNeedsYouReplyLabel, channelMessageLabel } = await import('./automation-source')
const { userCopyText } = await import('./factories')
const { StaticTranscriptView } = await import('./TranscriptView')

function renderUser(localRender: unknown, text = 'Run the nightly report'): string {
  return renderToStaticMarkup(<StaticTranscriptView container={{} as HTMLElement} running={false}
    msgs={[{ role: 'user', uuid: 'msg-1', turnId: 'turn-1', text, localRender }]} />)
}

describe('automationMessageLabel', () => {
  test('names the task behind a scheduled snapshot', () => {
    expect(automationMessageLabel({ origin: 'automation', taskName: 'Daily report' }, 'Scheduled task')).toBe('Scheduled task · Daily report')
  })
  test('falls back to the bare scheduled label', () => {
    expect(automationMessageLabel({ origin: 'automation' }, 'Scheduled task')).toBe('Scheduled task')
  })
  test('ignores rows a human authored', () => {
    expect(automationMessageLabel(undefined, 'Scheduled task')).toBeNull()
    expect(automationMessageLabel({ origin: 'goal' }, 'Scheduled task')).toBeNull()
    expect(automationMessageLabel([], 'Scheduled task')).toBeNull()
  })
})

describe('the transcript provenance caption', () => {
  test('a scheduled trigger row carries the caption', () => {
    const html = renderUser({ origin: 'automation', taskName: 'Daily report', taskId: 'cron-1', runId: 3, triggerType: 'scheduled' })
    expect(html).toContain('Scheduled task · Daily report')
  })
  test('a channel-originated row carries the channel provenance caption and suppresses inline edit', () => {
    expect(channelMessageLabel({ origin: 'channel', channelName: 'WeChat' }, '来自 {channel}')).toBe('来自 WeChat')
    expect(channelMessageLabel({ origin: 'channel', channelName: 'Feishu', senderLabel: 'Alice' }, 'From {channel}')).toBe('From Feishu · Alice')
    const html = renderUser({ origin: 'channel', channelId: 'wechat', channelName: 'WeChat', chatType: 'direct', displayText: 'Check today tasks' })
    expect(html).toContain('From WeChat')
    expect(html).toContain('Check today tasks')
    expect(html).not.toContain('data-action="edit"')
  })
  test('a typed row carries no caption', () => {
    expect(renderUser(undefined)).not.toContain('Scheduled task')
    expect(renderUser(undefined)).not.toContain('From WeChat')
    expect(renderUser(undefined, '[Re: typed literally] hello')).not.toContain('data-needs-you-source')
  })
  test('a Bot Needs You reply splits the item title into a source caption above a plain-text bubble', () => {
    expect(botNeedsYouReplyLabel({ origin: 'bot-needs-you', itemTitle: 'Confirm release' }, 'Reply')).toBe('Reply · Confirm release')
    expect(botNeedsYouReplyLabel({ origin: 'bot-needs-you', itemTitle: '确认推送项 2' }, '回复')).toBe('回复 · 确认推送项 2')
    expect(botNeedsYouReplyLabel({ origin: 'bot-needs-you', itemTitle: '   ' }, 'Reply')).toBeNull()
    expect(botNeedsYouReplyLabel({ origin: 'automation', taskName: 'Daily' }, 'Reply')).toBeNull()

    const localRender = {
      origin: 'bot-needs-you',
      itemTitle: 'Confirm release',
      itemId: 'item-rel-2',
      displayText: 'Selected: wait for all 4 items',
    }
    const modelText = '[Re: Confirm release] Selected: wait for all 4 items'
    const html = renderUser(localRender, modelText)
    expect(html).toContain('data-needs-you-source="item-rel-2"')
    expect(html).toContain('Reply · Confirm release')
    expect(html).toContain('Selected: wait for all 4 items')
    expect(html).not.toContain('[Re: Confirm release]')
    expect(html).not.toContain('msg-user-md')
    expect(userCopyText({ text: modelText, localRender }, true)).toBe('Selected: wait for all 4 items')
  })
})
