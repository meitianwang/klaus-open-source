import { describe, expect, test } from 'bun:test'
import { selectComposerSkillRows } from '../../chat/composer/composer-skills'
import {
  getSkillsCache,
  invalidateSkillsDataCache,
  normalizeSkillsData,
  loadSkillsData,
  updateCachedSkillEnabled,
  updateCachedSkillMode,
} from './data'
import { resolveClientSkillMode } from './localize'

describe('skill three-state invocation mode', () => {
  test('resolveClientSkillMode honors explicit mode, frontmatter default, and legacy enabled flags', () => {
    expect(resolveClientSkillMode({ invocationMode: 'auto', userEnabled: false })).toBe('auto')
    expect(resolveClientSkillMode({ invocationMode: 'manual', userEnabled: true })).toBe('manual')
    expect(resolveClientSkillMode({ invocationMode: 'off', userEnabled: true })).toBe('off')
    expect(resolveClientSkillMode({ userEnabled: false, disableModelInvocation: false })).toBe('off')
    expect(resolveClientSkillMode({ userEnabled: true, disableModelInvocation: true })).toBe('manual')
    expect(resolveClientSkillMode({ userEnabled: true, disableModelInvocation: false })).toBe('auto')
    expect(resolveClientSkillMode({ userEnabled: true })).toBe('auto')
    expect(resolveClientSkillMode(null)).toBe('off')
  })

  test('updateCachedSkillMode updates installed and market entries consistently', async () => {
    invalidateSkillsDataCache()
    const prevWindow = (globalThis as any).window
    ;(globalThis as any).window = {
      klaus: {
        skills: {
          list: async () => [{ dirName: 'alpha', name: 'Alpha', userEnabled: true, invocationMode: 'auto', disableModelInvocation: false }],
          market: async () => ({ items: [{ dirName: 'alpha', name: 'Alpha', installed: true, userEnabled: true, invocationMode: 'auto', disableModelInvocation: false }] }),
          builtin: async () => ({ items: [], error: null }),
        },
      },
    }
    try {
      await loadSkillsData(true)
      updateCachedSkillMode('alpha', 'manual')
      const manualCache = getSkillsCache()!
      expect(manualCache.installed[0]?.invocationMode).toBe('manual')
      expect(manualCache.installed[0]?.userEnabled).toBe(true)
      expect(manualCache.installed[0]?.disableModelInvocation).toBe(true)
      expect(manualCache.market[0]?.invocationMode).toBe('manual')

      updateCachedSkillEnabled('alpha', false)
      const offCache = getSkillsCache()!
      expect(offCache.installed[0]?.invocationMode).toBe('off')
      expect(offCache.installed[0]?.userEnabled).toBe(false)
      expect(offCache.installed[0]?.disableModelInvocation).toBe(false)

      const normalized = normalizeSkillsData(
        { status: 'fulfilled', value: offCache.installed },
        { status: 'fulfilled', value: { items: offCache.market } },
        { status: 'fulfilled', value: { items: [], error: null } },
      )
      expect(normalized.installed[0]?.invocationMode).toBe('off')
    } finally {
      invalidateSkillsDataCache()
      if (prevWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWindow
    }
  })

  test('composer skill menu keeps manual skills and omits off skills', () => {
    const rows = selectComposerSkillRows({
      installed: [
        { dirName: 'auto-skill', name: 'Auto Skill', userEnabled: true, invocationMode: 'auto' },
        { dirName: 'manual-skill', name: 'Manual Skill', userEnabled: true, invocationMode: 'manual', disableModelInvocation: true },
        { dirName: 'off-skill', name: 'Off Skill', userEnabled: false, invocationMode: 'off' },
      ],
      builtin: { items: [], error: null },
      projectCommands: [],
      loadFailedMessage: 'load failed',
    })
    expect(rows.map(row => row.name).sort()).toEqual(['auto-skill', 'manual-skill'])
  })
})
