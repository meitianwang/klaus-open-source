import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { GoalProgressRow } from './components'
import { GoalSnapshots } from './snapshots'
import {
  resetGoalContinueSessionStates,
  setGoalContinueSessionState,
  triggerGoalResumeContinue,
} from './continue-store'
import type { GoalSnapshot } from './types'
import { GoalResumeContinueRow } from '../transcript/TranscriptView'
import { chatStreamStore } from '../stream-store'

const baseGoal: GoalSnapshot = {
  goalId: 'goal-stalled-1',
  threadId: 'session-goal-continue',
  objective: 'Complete multi-crate refactor and pass verification',
  status: 'blocked',
  stopReason: 'Stream idle timeout after 3 retry turns',
  tokenBudget: null,
  tokensUsed: 12800,
  timeUsedSeconds: 185,
  createdAtMs: 1000,
  updatedAtMs: 2000,
}

afterEach(() => {
  resetGoalContinueSessionStates()
  chatStreamStore.setState(state => {
    const next = { ...state.sessions }
    delete next['session-goal-continue']
    return { ...state, sessions: next }
  })
  const win = globalThis.window as any
  if (win) {
    delete win.klausRequestTurnContinue
    delete win.currentLang
  }
})

describe('Goal resume-and-continue integration and single-click direct resume', () => {
  test('GoalProgressRow renders resume button with zero modal dialog markup on paused, blocked and usage_limited', () => {
    for (const status of ['paused', 'blocked', 'usage_limited'] as const) {
      const html = renderToStaticMarkup(
        <GoalProgressRow
          goal={{ ...baseGoal, status }}
          locale="zh-CN"
          onOpen={() => {}}
          onPause={async () => {}}
          onResume={async () => {}}
          onReviewResume={async () => ({ goal: { ...baseGoal, status }, objective: baseGoal.objective })}
          onClear={async () => {}}
        />,
      )
      expect(html).toContain('data-goal-action="resume"')
      expect(html).not.toContain('role="dialog"')
      expect(html).not.toContain('title=')
      expect(html).not.toContain('data-klaus-tip')
    }
  })

  test('GoalSnapshots detects stopReason updates without bumping generation or status', () => {
    const snapshots = new GoalSnapshots()
    snapshots.receive('thread-1', { ...baseGoal, stopReason: 'First stall reason' }, 2)
    const before = snapshots.get('thread-1')
    expect(before?.stopReason).toBe('First stall reason')
    snapshots.receive('thread-1', { ...baseGoal, stopReason: 'Updated stall reason' }, 2)
    const after = snapshots.get('thread-1')
    expect(after).not.toBe(before)
    expect(after?.stopReason).toBe('Updated stall reason')
  })

  test('GoalResumeContinueRow renders Resume goal and continue / 恢复目标并继续 when goal is resumable and turn is continuable', () => {
    const sessionId = 'session-goal-continue'
    const previousWindow = (globalThis as any).window
    ;(globalThis as any).window = Object.assign(previousWindow || {}, { currentLang: 'zh' })
    try {
      chatStreamStore.setState(state => ({
        ...state,
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...(state.sessions[sessionId] || {
              history: [],
              historyLoaded: true,
              liveUnits: [],
              running: false,
            }),
            history: [{ uuid: 'u1', role: 'user', text: 'Build project', turnId: 't1' } as any],
            historyLoaded: true,
            liveUnits: [{ id: 'err-1', type: 'live-error', text: 'Connection reset by peer' } as any],
            running: false,
            lastTerminalStatus: 'failed',
            turnStatuses: { t1: 'failed' },
            turnStartedAtMs: { t1: 1000 },
          } as any,
        },
      }))

      // Without a resumable stalled goal, row stays hidden.
      expect(renderToStaticMarkup(<GoalResumeContinueRow sessionId={sessionId} />)).toBe('')

      // With a resumable stalled goal in Chinese, renders 恢复目标并继续.
      setGoalContinueSessionState(sessionId, { resumable: true, continuing: false })
      const zhHtml = renderToStaticMarkup(<GoalResumeContinueRow sessionId={sessionId} />)
      expect(zhHtml).toContain('data-goal-error-action="resume-continue"')
      expect(zhHtml).toContain('恢复目标并继续')
      expect(zhHtml).not.toContain('disabled=""')

      // In English, renders Resume goal and continue.
      ;(globalThis as any).window.currentLang = 'en'
      const enHtml = renderToStaticMarkup(<GoalResumeContinueRow sessionId={sessionId} />)
      expect(enHtml).toContain('Resume goal and continue')

      // While continuing is in flight, button is disabled.
      setGoalContinueSessionState(sessionId, { resumable: true, continuing: true })
      const disabledHtml = renderToStaticMarkup(<GoalResumeContinueRow sessionId={sessionId} />)
      expect(disabledHtml).toContain('disabled=""')

      // While turn is actively running, row hides.
      expect(renderToStaticMarkup(<GoalResumeContinueRow sessionId={sessionId} running />)).toBe('')
    } finally {
      if (previousWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = previousWindow
    }
  })

  test('triggerGoalResumeContinue delegates through window.klausRequestTurnContinue', () => {
    const previousWindow = (globalThis as any).window
    const calls: string[] = []
    ;(globalThis as any).window = Object.assign(previousWindow || {}, {
      klausRequestTurnContinue: (sid: string) => calls.push(sid),
    })
    try {
      triggerGoalResumeContinue('session-goal-continue')
      expect(calls).toEqual(['session-goal-continue'])
    } finally {
      if (previousWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = previousWindow
    }
  })
})
