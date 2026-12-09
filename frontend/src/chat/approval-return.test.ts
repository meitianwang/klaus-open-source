import { describe, expect, test } from 'bun:test'
import { APPROVAL_RETURN_HYDRATION_WINDOW_MS, ApprovalReturnTracker } from './approval-return'

describe('ApprovalReturnTracker', () => {
  test('surfaces return banner only after all pending requests in the jumped-to conversation resolve', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-a', 'chat-b'])

    tracker.beginSwitch({
      fromSessionId: 'chat-a',
      toSessionId: 'chat-b',
      targetWaitingCount: 2,
      nowMs: 1000,
    })

    // Still 2 waiting requests: banner stays hidden so it never competes with the approval card.
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 2,
      availableSessionIds: sessions,
      nowMs: 1050,
    })).toBeNull()

    // 1 of 2 resolved: still hidden until every parked request on chat-b is handled.
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 1,
      availableSessionIds: sessions,
      nowMs: 1200,
    })).toBeNull()

    // All resolved: banner offers one-click return to chat-a.
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 1400,
    })).toEqual({
      targetSessionId: 'chat-b',
      origin: { kind: 'session', sessionId: 'chat-a' },
    })
  })

  test('does not false-trigger when switching to an ordinary non-waiting conversation that later requests approval', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-a', 'chat-b'])

    tracker.beginSwitch({
      fromSessionId: 'chat-a',
      toSessionId: 'chat-b',
      targetWaitingCount: 0,
      nowMs: 1000,
    })

    // 10 seconds later while actively working in chat-b, an approval appears and resolves.
    const later = 1000 + APPROVAL_RETURN_HYDRATION_WINDOW_MS + 8000
    tracker.observeWaitCount('chat-b', 1, later)
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: later + 500,
    })).toBeNull()
  })

  test('arms when restorePendingPermissions hydrates a pre-existing approval right after notification deep-link switch', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-a', 'chat-b'])

    tracker.beginSwitch({
      fromSessionId: 'chat-a',
      toSessionId: 'chat-b',
      targetWaitingCount: 0,
      nowMs: 2000,
    })

    // Host IPC returns pending permission 40ms after switchSession starts.
    tracker.observeWaitCount('chat-b', 1, 2040)
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 1,
      availableSessionIds: sessions,
      nowMs: 2050,
    })).toBeNull()

    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 5000,
    })).toEqual({
      targetSessionId: 'chat-b',
      origin: { kind: 'session', sessionId: 'chat-a' },
    })
  })

  test('preserves original conversation across chained jumps (A -> B -> C) and clears upon returning to A', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-a', 'chat-b', 'chat-c'])

    tracker.beginSwitch({ fromSessionId: 'chat-a', toSessionId: 'chat-b', targetWaitingCount: 1, nowMs: 100 })
    tracker.observeWaitCount('chat-b', 0, 200)
    tracker.beginSwitch({ fromSessionId: 'chat-b', toSessionId: 'chat-c', targetWaitingCount: 1, nowMs: 300 })

    expect(tracker.visibleBanner({
      activeSessionId: 'chat-c',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 400,
    })).toEqual({
      targetSessionId: 'chat-c',
      origin: { kind: 'session', sessionId: 'chat-a' },
    })

    // Returning to chat-a clears the state cleanly.
    tracker.beginSwitch({ fromSessionId: 'chat-c', toSessionId: 'chat-a', targetWaitingCount: 0, nowMs: 500 })
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-a',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 510,
    })).toBeNull()
  })

  test('hides temporarily if a second follow-up approval arrives and reappears once resolved', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-a', 'chat-b'])

    tracker.beginSwitch({ fromSessionId: 'chat-a', toSessionId: 'chat-b', targetWaitingCount: 1, nowMs: 100 })
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 200,
    })).not.toBeNull()

    // Immediate next tool call asks for approval too.
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 1,
      availableSessionIds: sessions,
      nowMs: 500,
    })).toBeNull()

    // Second approval resolved: return bar comes back.
    expect(tracker.visibleBanner({
      activeSessionId: 'chat-b',
      activeWaitingCount: 0,
      availableSessionIds: sessions,
      nowMs: 800,
    })).toEqual({
      targetSessionId: 'chat-b',
      origin: { kind: 'session', sessionId: 'chat-a' },
    })
  })

  test('supports returning to an unsent new-chat draft but ignores blank welcome screen, deleted origin, or user staying to send', () => {
    const tracker = new ApprovalReturnTracker()
    const sessions = new Set(['chat-b'])

    // Blank welcome screen does not arm.
    tracker.beginSwitch({ fromSessionId: null, fromHasNewChatDraft: false, toSessionId: 'chat-b', targetWaitingCount: 1, nowMs: 100 })
    expect(tracker.visibleBanner({ activeSessionId: 'chat-b', activeWaitingCount: 0, availableSessionIds: sessions, nowMs: 200 })).toBeNull()

    // Unsent new-chat draft arms and offers return to draft.
    tracker.beginSwitch({ fromSessionId: null, fromHasNewChatDraft: true, toSessionId: 'chat-b', targetWaitingCount: 1, nowMs: 300 })
    expect(tracker.visibleBanner({ activeSessionId: 'chat-b', activeWaitingCount: 0, availableSessionIds: sessions, nowMs: 400 })).toEqual({
      targetSessionId: 'chat-b',
      origin: { kind: 'new-chat' },
    })

    // Sending a message in chat-b clears the return prompt.
    tracker.clearIfTarget('chat-b')
    expect(tracker.visibleBanner({ activeSessionId: 'chat-b', activeWaitingCount: 0, availableSessionIds: sessions, nowMs: 450 })).toBeNull()

    // Deleted/archived origin session suppresses and clears the banner.
    tracker.beginSwitch({ fromSessionId: 'deleted-chat', toSessionId: 'chat-b', targetWaitingCount: 1, nowMs: 500 })
    expect(tracker.visibleBanner({ activeSessionId: 'chat-b', activeWaitingCount: 0, availableSessionIds: sessions, nowMs: 600 })).toBeNull()
  })
})
