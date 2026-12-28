import { describe, expect, test } from 'bun:test'
import { handleTrayOpenSettings, resolveSettingsTab } from './shell'

describe('tray:open-settings Screen Companion onboarding routing', () => {
  test('maps computer-use and screen-companion aliases to screenCompanion tab', () => {
    expect(resolveSettingsTab('computer-use')).toBe('screenCompanion')
    expect(resolveSettingsTab('screen-companion')).toBe('screenCompanion')
    expect(resolveSettingsTab('screenCompanion')).toBe('screenCompanion')
  })

  test('forwards { tab: "computer-use", openOnboarding: true } to open settings and launch onboarding modal', () => {
    let openedTab: string | undefined
    let onboardingTriggered = false
    handleTrayOpenSettings(
      { tab: 'computer-use', openOnboarding: true },
      {
        isActive: () => false,
        open: tab => { openedTab = tab },
        loadTab: () => {},
        dispatchOnboarding: () => { onboardingTriggered = true },
      },
    )
    expect(openedTab).toBe('screenCompanion')
    expect(onboardingTriggered).toBe(true)
  })

  test('switches tab without closing when settings view is already active', () => {
    let loadedTab: string | undefined
    let openCalled = false
    handleTrayOpenSettings(
      { tab: 'computer-use', openOnboarding: true },
      {
        isActive: () => true,
        open: () => { openCalled = true },
        loadTab: tab => { loadedTab = tab },
        dispatchOnboarding: () => {},
      },
    )
    expect(openCalled).toBe(false)
    expect(loadedTab).toBe('screenCompanion')
  })
})
