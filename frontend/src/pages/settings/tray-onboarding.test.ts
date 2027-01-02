import { describe, expect, test } from 'bun:test'
import { handleTrayOpenSettings, resolveSettingsTab } from './shell'

describe('tray:open-settings and legacy settings tab alias routing', () => {
  test('maps computer-use, screen-companion, and legacy voice aliases to active tabs', () => {
    expect(resolveSettingsTab('computer-use')).toBe('screenCompanion')
    expect(resolveSettingsTab('screen-companion')).toBe('screenCompanion')
    expect(resolveSettingsTab('screenCompanion')).toBe('screenCompanion')
    expect(resolveSettingsTab('voice')).toBe('voiceInput')
  })

  test('forwards { tab: "computer-use" } to open Screen Companion settings when inactive', () => {
    let openedTab: string | undefined
    handleTrayOpenSettings(
      { tab: 'computer-use' },
      {
        isActive: () => false,
        open: tab => { openedTab = tab },
        loadTab: () => {},
      },
    )
    expect(openedTab).toBe('screenCompanion')
  })

  test('switches tab without reopening when settings view is already active', () => {
    let loadedTab: string | undefined
    let openCalled = false
    handleTrayOpenSettings(
      { tab: 'computer-use' },
      {
        isActive: () => true,
        open: () => { openCalled = true },
        loadTab: tab => { loadedTab = tab },
      },
    )
    expect(openCalled).toBe(false)
    expect(loadedTab).toBe('screenCompanion')
  })
})
