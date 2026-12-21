import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BrowserCookiesSnapshot } from '../../../../contracts/browser-cookies'
import type { BrowserSettingsSnapshot } from '../../../../contracts/browser-settings'

let BrowserCookiesManager: typeof import('./browser-cookies').BrowserCookiesManager
let BrowserSettingsView: typeof import('./browser-tab').BrowserSettingsView
let browserCookiesText: typeof import('../../i18n/browser-cookies-messages').browserCookiesText

const previousWindow = (globalThis as any).window

beforeAll(async () => {
  const host = globalThis as any
  if (!host.window) {
    const listeners = new Map<string, Set<() => void>>()
    host.window = {
      currentLang: 'en',
      addEventListener(event: string, fn: () => void) {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(fn)
      },
      removeEventListener(event: string, fn: () => void) {
        listeners.get(event)?.delete(fn)
      },
      dispatchEvent(ev: { type: string }) {
        for (const fn of listeners.get(ev.type) ?? []) fn()
      },
    }
  }
  const cookiesMod = await import('./browser-cookies')
  const tabMod = await import('./browser-tab')
  const copyMod = await import('../../i18n/browser-cookies-messages')
  BrowserCookiesManager = cookiesMod.BrowserCookiesManager
  BrowserSettingsView = tabMod.BrowserSettingsView
  browserCookiesText = copyMod.browserCookiesText
})

afterAll(() => {
  const host = globalThis as any
  if (previousWindow === undefined) {
    delete host.window
  } else {
    host.window = previousWindow
  }
})

const sampleCookiesSnapshot: BrowserCookiesSnapshot = {
  ok: true,
  totalCookies: 3,
  totalSites: 2,
  activeHost: 'docs.example.com',
  sites: [
    {
      site: 'example.com',
      cookieCount: 2,
      sessionCount: 1,
      persistentCount: 1,
      secureCount: 2,
      cookies: [
        {
          id: '1',
          name: '__Host-session',
          domain: '.example.com',
          site: 'example.com',
          path: '/',
          secure: true,
          httpOnly: true,
          hostOnly: false,
          session: true,
          sameSite: 'lax',
          expiresAt: null,
        },
        {
          id: '2',
          name: 'local_pref',
          domain: 'example.com',
          site: 'example.com',
          path: '/settings',
          secure: true,
          httpOnly: false,
          hostOnly: true,
          session: false,
          sameSite: 'strict',
          expiresAt: 1_900_000_000_000,
        },
      ],
    },
    {
      site: 'studio.test',
      cookieCount: 1,
      sessionCount: 1,
      persistentCount: 0,
      secureCount: 1,
      cookies: [
        {
          id: '3',
          name: 'studio_csrf',
          domain: 'studio.test',
          site: 'studio.test',
          path: '/',
          secure: true,
          httpOnly: true,
          hostOnly: true,
          session: true,
          sameSite: 'no_restriction',
          expiresAt: null,
        },
      ],
    },
  ],
}

const settingsSnapshot: BrowserSettingsSnapshot = {
  enabled: true,
  chromeEnabled: false,
  showFullUrl: false,
  annotationScreenshots: 'necessary',
  webUrlTarget: 'system-default',
  localUrlTarget: 'in-app',
  downloadDirectory: null,
  promptForDownloads: false,
  defaultPolicy: { browsing: 'allow', downloads: 'allow', uploads: 'allow', siteTools: 'allow', debug: 'deny' },
  originRules: [],
  sitePermissions: [],
  approvalMode: 'alwaysAsk',
  screenshotMode: 'alwaysInclude',
  allowedOrigins: [],
  deniedOrigins: [],
}

describe('built-in browser per-site cookie manager', () => {
  test('renders per-site cookie metadata, attributes, and clear controls without native select elements', () => {
    ;(globalThis as any).window.currentLang = 'en'
    const markup = renderToStaticMarkup(
      <BrowserCookiesManager initialSnapshot={sampleCookiesSnapshot} onBack={() => {}} />,
    )
    expect(markup).toContain('example.com')
    expect(markup).toContain('studio.test')
    expect(markup).toContain('2 cookies')
    expect(markup).toContain('1 cookie')
    expect(markup).toContain('Clear site')
    expect(markup).toContain('data-cookie-search="1"')
    expect(markup).not.toContain('<select')
  })

  test('scopes toolbar view to active HTTP(S) host and expands applicable cookies without raw values', () => {
    ;(globalThis as any).window.currentLang = 'en'
    const markup = renderToStaticMarkup(
      <BrowserCookiesManager
        activeUrl="https://docs.example.com/guide"
        initialSnapshot={sampleCookiesSnapshot}
      />,
    )
    // Scoped to docs.example.com: includes .example.com subdomain cookie (__Host-session),
    // excludes host-only example.com cookie (local_pref) and unrelated studio.test
    expect(markup).toContain('data-cookie-scope="current"')
    expect(markup).toContain('data-cookie-scope="all"')
    expect(markup).toContain('docs.example.com')
    expect(markup).toContain('__Host-session')
    expect(markup).toContain('HttpOnly')
    expect(markup).toContain('Secure')
    expect(markup).toContain('SameSite=Lax')
    expect(markup).not.toContain('local_pref')
    expect(markup).not.toContain('studio.test')
  })

  test('provides localized Chinese copy and integrates cleanly into BrowserSettingsView', () => {
    ;(globalThis as any).window.currentLang = 'zh'
    expect(browserCookiesText('site_cookies_title', undefined, 'zh')).toBe('站点 Cookie')
    expect(browserCookiesText('site_cookies_cleared_toast', { site: 'example.com', count: 2 }, 'zh')).toBe(
      '已清除 example.com 的 2 个 Cookie',
    )

    const zhMarkup = renderToStaticMarkup(
      <BrowserCookiesManager
        activeUrl="https://docs.example.com/guide"
        initialSnapshot={sampleCookiesSnapshot}
      />,
    )
    expect(zhMarkup).toContain('当前站点')
    expect(zhMarkup).toContain('全部站点')
    expect(zhMarkup).toContain('清除该站点')

    ;(globalThis as any).window.currentLang = 'en'
    const settingsMarkup = renderToStaticMarkup(
      <BrowserSettingsView
        snapshot={settingsSnapshot}
        busy=""
        onToggleEnabled={() => {}}
        onPatch={() => {}}
        onClearData={() => {}}
        onOpenHistory={() => {}}
        onOpenCookies={() => {}}
        onOpenDownloads={() => {}}
        onChooseDownloadDirectory={() => {}}
        onSetChromeEnabled={() => {}}
        onAddOrigin={async () => true}
        onSetDefaultPolicy={() => {}}
        onSetOriginPolicy={() => {}}
        onRemoveOrigin={() => {}}
        onSetSitePermission={() => {}}
        onOpenChromeSetup={() => {}}
      />,
    )
    expect(settingsMarkup).toContain('id="browser-cookies-manage"')
    expect(settingsMarkup).toContain('Site cookies')
    expect(settingsMarkup).not.toContain('<select')
  })
})
