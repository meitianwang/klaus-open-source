import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import {
  PRIVACY_MODE_KEY,
  PRIVACY_MODE_LOCAL_STORAGE_KEY,
  isPrivacyModeEnabled,
  maskAccountId,
  maskAccountIdentifier,
  maskEmail,
  maskHandle,
  maskInviteLink,
  maskPhone,
  serializePrivacyMode,
} from '../../../../shared/privacy-mode'
import { PREFERENCES } from '../../../../main/services/klaus-control/preferences'

const originalGlobals = new Map<string, PropertyDescriptor | undefined>()
let happyWindow: any
let React: any
let act: any
let createRoot: any
let privacyModule: typeof import('./privacy-mode')
let profileTabModule: typeof import('../../pages/settings/profile-tab')
let factoriesModule: typeof import('../transcript/factories')
let SubscriptionCardBody: any

function setGlobal(name: string, value: unknown): void {
  if (!originalGlobals.has(name)) {
    originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  })
}

beforeAll(async () => {
  happyWindow = new Window({ url: 'http://localhost/' })
  setGlobal('window', happyWindow)
  setGlobal('document', happyWindow.document)
  setGlobal('HTMLElement', happyWindow.HTMLElement)
  setGlobal('Element', happyWindow.Element)
  setGlobal('Node', happyWindow.Node)
  setGlobal('Event', happyWindow.Event)
  setGlobal('CustomEvent', happyWindow.CustomEvent)
  setGlobal('MouseEvent', happyWindow.MouseEvent)
  setGlobal('localStorage', happyWindow.localStorage)
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true)

  React = await import('react')
  ;({ act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  privacyModule = await import('./privacy-mode')
  profileTabModule = await import('../../pages/settings/profile-tab')
  factoriesModule = await import('../transcript/factories')
  ;({ SubscriptionCardBody } = await import('../../pages/settings/subscription-card'))
})

afterEach(() => {
  privacyModule?._resetPrivacyModeForTests(false)
  if (happyWindow) {
    happyWindow.document.body.innerHTML = ''
    delete happyWindow.document.documentElement.dataset.privacyMode
    happyWindow.localStorage.clear()
    delete happyWindow.__klausProfileAvatar
    delete happyWindow.bootstrapProfile
    delete happyWindow.showToast
    delete happyWindow.klaus
    delete happyWindow.settingsApi
    happyWindow.currentLang = 'en'
  }
})

afterAll(() => {
  for (const [name, desc] of originalGlobals.entries()) {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete (globalThis as any)[name]
  }
  originalGlobals.clear()
})

describe('shared privacy-mode helpers', () => {
  test('parses and serializes persisted preference values with off default', () => {
    expect(isPrivacyModeEnabled(undefined)).toBe(false)
    expect(isPrivacyModeEnabled(null)).toBe(false)
    expect(isPrivacyModeEnabled('')).toBe(false)
    expect(isPrivacyModeEnabled('off')).toBe(false)
    expect(isPrivacyModeEnabled('false')).toBe(false)
    expect(isPrivacyModeEnabled('on')).toBe(true)
    expect(isPrivacyModeEnabled('true')).toBe(true)
    expect(isPrivacyModeEnabled('1')).toBe(true)
    expect(isPrivacyModeEnabled(true)).toBe(true)
    expect(serializePrivacyMode(true)).toBe('on')
    expect(serializePrivacyMode(false)).toBe('off')
  })

  test('masks emails, phones, handles, opaque IDs, and invite links cleanly', () => {
    expect(maskEmail('alice.wang@example.com')).toBe('a***@e***.com')
    expect(maskEmail('x@co.io')).toBe('x***@c***.io')
    expect(maskPhone('13812345678')).toBe('138****5678')
    expect(maskPhone('+86 13812345678')).toBe('+86 138****5678')
    expect(maskHandle('@alice_dev')).toBe('demo')
    expect(maskHandle('')).toBe('')
    expect(maskAccountId('usr_98ab76cd')).toBe('us••••cd')

    expect(maskAccountIdentifier('Alice Wang <alice@corp.dev>', 'Demo account')).toBe('a***@c***.dev')
    expect(maskAccountIdentifier('+86 13900139000', 'Demo account')).toBe('+86 139****9000')
    expect(maskAccountIdentifier('@alice', 'Demo account')).toBe('@demo')
    expect(maskAccountIdentifier('usr_01928374', 'Demo account')).toBe('us••••74')
    expect(maskAccountIdentifier('Alice Wang', 'Demo account')).toBe('Demo account')
    expect(maskAccountIdentifier('Alice Wang', 'Demo account', 1)).toBe('Demo account 2')

    expect(maskInviteLink('klaus://friend?email=alice@example.com')).toBe('klaus://friend?email=a***@e***.com')
    expect(maskInviteLink('https://example.org/invite?email=alice%40example.com&v=1')).toBe('https://example.org/invite?email=a***@e***.com&v=1')
  })

  test('control catalog registers privacyMode on appearance.privacy_mode with off default', () => {
    const entry = PREFERENCES.find(pref => pref.name === 'privacyMode')
    expect(entry).toBeDefined()
    expect(entry?.row).toBe(PRIVACY_MODE_KEY)
    expect(entry?.unset).toBe('off')
    expect(entry?.values.kind).toBe('switch')
  })
})

describe('privacy-mode runtime state, persistence, and cross-window sync', () => {
  test('persists toggle, syncs DOM and sidebar profile, and restores real data on disable', async () => {
    const kvStore = new Map<string, string>([
      ['display_name', 'Alice Chen'],
      ['avatar_data_url', 'data:image/png;base64,AAAA'],
    ])
    const preferenceListeners: Array<(payload: { key?: string }) => void> = []
    const toasts: string[] = []

    happyWindow.currentLang = 'zh'
    happyWindow.showToast = (msg: string) => { toasts.push(msg) }
    happyWindow.settingsApi = {
      kv: {
        get: async (key: string) => kvStore.get(key) ?? null,
        set: async (key: string, value: string) => {
          kvStore.set(key, value)
          return { ok: true }
        },
      },
    }
    happyWindow.klaus = {
      settings: happyWindow.settingsApi,
      on: {
        appPreferencesChanged: (cb: (payload: { key?: string }) => void) => {
          preferenceListeners.push(cb)
          return () => {
            const idx = preferenceListeners.indexOf(cb)
            if (idx >= 0) preferenceListeners.splice(idx, 1)
          }
        },
      },
    }
    happyWindow.bootstrapProfile = () => profileTabModule.bootstrapProfile()

    happyWindow.document.body.innerHTML = `
      <div id="sidebar-user-settings"><span class="sidebar-avatar">A</span></div>
      <div id="sidebar-profile">
        <span class="sidebar-avatar">A</span>
        <span class="sidebar-username">Alice Chen</span>
      </div>
      <button type="button" id="menu-privacy" role="menuitemcheckbox" aria-checked="false">
        <span data-privacy-menu-icon></span>
        <span data-privacy-menu-label></span>
        <span data-privacy-menu-state></span>
      </button>
    `

    await privacyModule.bootstrapPrivacyMode()
    await profileTabModule.bootstrapProfile()

    // Initially off: real identity is displayed.
    expect(privacyModule.getPrivacyMode()).toBe(false)
    expect(happyWindow.document.querySelector('.sidebar-username')?.textContent).toBe('Alice Chen')
    expect((happyWindow.document.querySelector('.sidebar-avatar') as HTMLElement).style.backgroundImage).toContain('data:image/png;base64,AAAA')
    expect(factoriesModule.renderOwnerSenderAvatarHtml()).toContain('data:image/png;base64,AAAA')

    // Turn ON via setPrivacyMode: presentation is masked, real KV stays untouched.
    const ok = await privacyModule.setPrivacyMode(true, { notify: true })
    expect(ok).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(kvStore.get(PRIVACY_MODE_KEY)).toBe('on')
    expect(kvStore.get('display_name')).toBe('Alice Chen')
    expect(kvStore.get('avatar_data_url')).toBe('data:image/png;base64,AAAA')
    expect(happyWindow.localStorage.getItem(PRIVACY_MODE_LOCAL_STORAGE_KEY)).toBe('on')
    expect(happyWindow.document.documentElement.dataset.privacyMode).toBe('on')

    const menuBtn = happyWindow.document.getElementById('menu-privacy')!
    expect(menuBtn.getAttribute('aria-checked')).toBe('true')
    expect(menuBtn.classList.contains('is-privacy-active')).toBe(true)
    expect(menuBtn.querySelector('[data-privacy-menu-state]')?.textContent).toBe('已开启')
    expect(happyWindow.document.querySelector('.sidebar-username')?.textContent).toBe('演示用户')
    const avatars = Array.from(happyWindow.document.querySelectorAll('.sidebar-avatar')) as HTMLElement[]
    expect(avatars.length).toBe(2)
    for (const avatar of avatars) {
      expect(avatar.classList.contains('is-privacy-avatar')).toBe(true)
      expect(avatar.style.backgroundImage).toBe('')
      expect(avatar.querySelector('.privacy-avatar-glyph')).not.toBeNull()
    }
    const maskedOwnerHtml = factoriesModule.renderOwnerSenderAvatarHtml()
    expect(maskedOwnerHtml).toContain('data-privacy-masked="true"')
    expect(maskedOwnerHtml).not.toContain('data:image/png;base64,AAAA')
    expect(toasts.at(-1)).toBe('已开启隐私演示模式')

    // Simulate another window turning privacy mode OFF via appPreferencesChanged broadcast.
    kvStore.set(PRIVACY_MODE_KEY, 'off')
    for (const listener of preferenceListeners) listener({ key: PRIVACY_MODE_KEY })
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(privacyModule.getPrivacyMode()).toBe(false)
    expect(happyWindow.document.documentElement.dataset.privacyMode).toBeUndefined()
    expect(menuBtn.getAttribute('aria-checked')).toBe('false')
    expect(happyWindow.document.querySelector('.sidebar-username')?.textContent).toBe('Alice Chen')
    expect((happyWindow.document.querySelector('.sidebar-avatar') as HTMLElement).style.backgroundImage).toContain('data:image/png;base64,AAAA')
    expect(factoriesModule.renderOwnerSenderAvatarHtml()).toContain('data:image/png;base64,AAAA')
  })

  test('rolls back optimistic state when host KV write fails', async () => {
    happyWindow.settingsApi = {
      kv: {
        get: async () => 'off',
        set: async () => ({ ok: false, error: 'disk full' }),
      },
    }
    happyWindow.klaus = { settings: happyWindow.settingsApi }
    const toasts: string[] = []
    happyWindow.showToast = (msg: string) => { toasts.push(msg) }

    const result = await privacyModule.setPrivacyMode(true)
    expect(result).toBe(false)
    expect(privacyModule.getPrivacyMode()).toBe(false)
    expect(happyWindow.document.documentElement.dataset.privacyMode).toBeUndefined()
    expect(toasts).toContain('disk full')
  })

  test('masks and restores model-source logged-in accounts live without mutating account IDs', async () => {
    const kvStore = new Map<string, string>()
    happyWindow.currentLang = 'en'
    happyWindow.currentSessionId = 'session-privacy'
    happyWindow.klsLoading = { render: () => '<div>loading</div>' }
    happyWindow.klausDialog = { confirm: async () => true }
    happyWindow.settingsApi = {
      kv: {
        get: async (key: string) => kvStore.get(key) ?? null,
        set: async (key: string, value: string) => { kvStore.set(key, value); return { ok: true } },
      },
    }
    happyWindow.klaus = {
      settings: happyWindow.settingsApi,
      networkProxy: {
        get: async () => ({ enabled: false, mode: 'global', protocol: 'http', host: '', port: 0, bypass: '', sources: {} }),
      },
      auth: {
        status: async () => ({
          loggedIn: true,
          account: 'alice.personal@example.com',
          subscriptionType: 'max',
          accounts: [
            { id: 'acct-primary', email: 'alice.personal@example.com', displayName: 'Alice', isCurrent: true },
            { id: 'acct-work', email: 'bob.work@company.org', displayName: 'Bob', isCurrent: false },
          ],
        }),
      },
    }

    const host = happyWindow.document.createElement('div')
    happyWindow.document.body.appendChild(host)
    const root = createRoot(host)

    await act(async () => {
      root.render(React.createElement(SubscriptionCardBody, {
        mode: 'subscription',
        reloadSeq: 0,
        reload: () => {},
      }))
      await new Promise(resolve => setTimeout(resolve, 20))
    })

    // Privacy OFF -> real emails visible.
    expect(host.textContent).toContain('alice.personal@example.com')
    expect(host.textContent).toContain('bob.work@company.org')

    // Turn Privacy Mode ON -> emails masked immediately, real data-account-id preserved.
    await act(async () => {
      await privacyModule.setPrivacyMode(true)
    })
    expect(host.textContent).not.toContain('alice.personal@example.com')
    expect(host.textContent).not.toContain('bob.work@company.org')
    expect(host.textContent).toContain('a***@e***.com')
    expect(host.textContent).toContain('b***@c***.org')
    expect(host.querySelector('[data-account-id="acct-primary"]')).not.toBeNull()
    expect(host.querySelector('[data-switch-account="acct-work"]')).not.toBeNull()

    // Turn Privacy Mode OFF -> real emails restored immediately without reload.
    await act(async () => {
      await privacyModule.setPrivacyMode(false)
    })
    expect(host.textContent).toContain('alice.personal@example.com')
    expect(host.textContent).toContain('bob.work@company.org')

    await act(async () => { root.unmount() })
  })
})
