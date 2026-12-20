import { afterEach, describe, expect, test } from 'bun:test'
import type { InterruptedRecoverySnapshot, RecoveryResolveRequest, RecoveryResolveResult } from '../../../../contracts/session-recovery'
import {
  applySessionRecoverySnapshot,
  keepAllRecoveryItemsPaused,
  resetSessionRecovery,
  resumeSelectedRecoveryItems,
  sessionRecoverySnapshot,
  setAllRecoveryItemsSelected,
  toggleRecoveryItem,
} from './store'

const sampleSnapshot: InterruptedRecoverySnapshot = {
  visible: true,
  scanning: false,
  busy: false,
  lastError: null,
  items: [
    {
      sessionId: 's1',
      title: 'Refactor updater handoff',
      projectName: 'klaus',
      reason: 'update',
      tailStatus: 'interrupted',
      tailTurnId: 't1',
      interruptedAtMs: Date.now() - 120_000,
      isBot: false,
      error: null,
    },
    {
      sessionId: 's2',
      title: 'Investigate queue flake',
      projectName: 'desktop',
      reason: 'crash',
      tailStatus: 'unfinished',
      tailTurnId: 't2',
      interruptedAtMs: Date.now() - 600_000,
      isBot: true,
      error: null,
    },
    {
      sessionId: 's3',
      title: '',
      projectName: null,
      reason: 'quit',
      tailStatus: 'failed',
      tailTurnId: 't3',
      interruptedAtMs: Date.now() - 3_600_000,
      isBot: false,
      error: null,
    },
  ],
}

afterEach(() => {
  resetSessionRecovery()
  delete (globalThis as { window?: unknown }).window
})

describe('session recovery store', () => {
  test('defaults all arrived items to selected and preserves manual toggles on refresh', () => {
    applySessionRecoverySnapshot(sampleSnapshot)
    expect(sessionRecoverySnapshot().visible).toBe(true)
    expect(sessionRecoverySnapshot().selectedIds).toEqual(['s1', 's2', 's3'])

    toggleRecoveryItem('s2')
    expect(sessionRecoverySnapshot().selectedIds).toEqual(['s1', 's3'])

    // Re-applying snapshot keeps existing toggle state while selecting any brand-new item.
    applySessionRecoverySnapshot({
      ...sampleSnapshot,
      items: [
        ...sampleSnapshot.items,
        {
          sessionId: 's4',
          title: 'New item',
          projectName: null,
          reason: 'restart',
          tailStatus: 'interrupted',
          tailTurnId: 't4',
          interruptedAtMs: Date.now() - 30_000,
          isBot: false,
          error: null,
        },
      ],
    })
    expect(sessionRecoverySnapshot().selectedIds).toEqual(['s1', 's3', 's4'])

    setAllRecoveryItemsSelected(false)
    expect(sessionRecoverySnapshot().selectedIds).toEqual([])
    setAllRecoveryItemsSelected(true)
    expect(sessionRecoverySnapshot().selectedIds).toEqual(['s1', 's2', 's3', 's4'])
  })

  test('sends exact checked ids for resume and ignores empty selection', async () => {
    const calls: RecoveryResolveRequest[] = []
    ;(globalThis as { window?: unknown }).window = {
      klaus: {
        session: {
          recoveryResolve: async (req: RecoveryResolveRequest): Promise<RecoveryResolveResult> => {
            calls.push(req)
            return {
              ok: true,
              resumedIds: req.resumeIds ?? [],
              pausedIds: ['s2', 's3'],
              failed: [],
              snapshot: { visible: false, scanning: false, busy: false, items: [], lastError: null },
            }
          },
        },
      },
    }

    applySessionRecoverySnapshot(sampleSnapshot)
    setAllRecoveryItemsSelected(false)
    expect(await resumeSelectedRecoveryItems()).toBeNull()
    expect(calls).toHaveLength(0)

    toggleRecoveryItem('s1')
    const result = await resumeSelectedRecoveryItems()
    expect(result?.ok).toBe(true)
    expect(calls).toEqual([{ action: 'resume', resumeIds: ['s1'] }])
    expect(sessionRecoverySnapshot().visible).toBe(false)
    expect(sessionRecoverySnapshot().items).toEqual([])
  })

  test('keep-paused disposes all items and surfaces errors cleanly without losing selection', async () => {
    const calls: RecoveryResolveRequest[] = []
    let shouldFail = true
    ;(globalThis as { window?: unknown }).window = {
      klaus: {
        session: {
          recoveryResolve: async (req: RecoveryResolveRequest): Promise<RecoveryResolveResult> => {
            calls.push(req)
            if (shouldFail) throw new Error('network busy')
            return {
              ok: true,
              resumedIds: [],
              pausedIds: ['s1', 's2', 's3'],
              failed: [],
              snapshot: { visible: false, scanning: false, busy: false, items: [], lastError: null },
            }
          },
        },
      },
    }

    applySessionRecoverySnapshot(sampleSnapshot)
    toggleRecoveryItem('s3')
    expect(await resumeSelectedRecoveryItems()).toBeNull()
    expect(sessionRecoverySnapshot().busy).toBe(false)
    expect(sessionRecoverySnapshot().lastError).toBe('network busy')
    expect(sessionRecoverySnapshot().selectedIds).toEqual(['s1', 's2'])

    shouldFail = false
    const paused = await keepAllRecoveryItemsPaused()
    expect(paused?.ok).toBe(true)
    expect(calls[1]).toEqual({ action: 'pause-all' })
    expect(sessionRecoverySnapshot().visible).toBe(false)
  })
})
