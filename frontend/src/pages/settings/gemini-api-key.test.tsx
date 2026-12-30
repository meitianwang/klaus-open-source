import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OVERSEAS_MODEL_SOURCES, defaultUseProxyForSource } from '../../../../contracts/network-proxy-settings'
import { knownModelSourceErrorText } from '../../app/model-source-errors'
import { I18N } from '../../i18n/messages'
import { AUTH_MODE_ORDER, normalizeAuthMode, sourceLabel } from './model-shared'

let renderUsageSnapshot: typeof import('../../chat/usage-dashboard').renderUsageSnapshot
let authErrorText: typeof import('./subscription-card').authErrorText
let readSubscriptionStatus: typeof import('./subscription-card').readSubscriptionStatus
let SUBSCRIPTION_SOURCES: typeof import('./subscription-card').SUBSCRIPTION_SOURCES
let SubscriptionCardBody: typeof import('./subscription-card').SubscriptionCardBody
let previousImportWindow: unknown

beforeAll(async () => {
  const target = globalThis as Record<string, unknown>
  previousImportWindow = target.window
  const current = target.window && typeof target.window === 'object' ? (target.window as Record<string, unknown>) : {}
  target.window = {
    ...current,
    currentLang: 'zh',
    addEventListener: current.addEventListener || (() => {}),
    removeEventListener: current.removeEventListener || (() => {}),
    dispatchEvent: current.dispatchEvent || (() => true),
  }
  const usageMod = await import('../../chat/usage-dashboard')
  const cardMod = await import('./subscription-card')
  renderUsageSnapshot = usageMod.renderUsageSnapshot
  authErrorText = cardMod.authErrorText
  readSubscriptionStatus = cardMod.readSubscriptionStatus
  SUBSCRIPTION_SOURCES = cardMod.SUBSCRIPTION_SOURCES
  SubscriptionCardBody = cardMod.SubscriptionCardBody
})

afterAll(() => {
  const target = globalThis as Record<string, unknown>
  if (previousImportWindow === undefined) delete target.window
  else target.window = previousImportWindow
})

async function withWindow<T>(overrides: Record<string, unknown>, fn: () => T | Promise<T>): Promise<T> {
  const target = globalThis as Record<string, unknown>
  const prev = target.window
  target.window = {
    currentLang: 'zh',
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    klsLoading: { render: () => '' },
    klaus: {
      geminiAuth: {
        status: async () => ({ loggedIn: false }),
        setApiKey: async () => ({ ok: true, loggedIn: true }),
        logout: async () => ({ ok: true, loggedIn: false }),
        models: async () => ({ ok: true, models: [] }),
      },
      app: { openExternal: async () => {} },
    },
    ...overrides,
  }
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete target.window
    else target.window = prev
  }
}

describe('standalone Gemini API Key model source', () => {
  test('is registered in AUTH_MODE_ORDER, SUBSCRIPTION_SOURCES, and OVERSEAS_MODEL_SOURCES', () => {
    expect(AUTH_MODE_ORDER).toContain('gemini')
    expect(normalizeAuthMode('gemini')).toBe('gemini')
    expect(SUBSCRIPTION_SOURCES.gemini).toBeDefined()
    expect(SUBSCRIPTION_SOURCES.gemini.apiKey?.consoleUrl).toBe('https://aistudio.google.com/apikey')
    expect(OVERSEAS_MODEL_SOURCES).toContain('gemini')
    expect(defaultUseProxyForSource('gemini')).toBe(true)
    expect(sourceLabel('gemini', key => I18N.zh[key])).toBe('Gemini API Key')
    expect(sourceLabel('gemini', key => I18N.en[key])).toBe('Gemini API Key')
  })

  test('renders Gemini API Key settings card with key field, optional base URL, and Google AI Studio guidance', async () => {
    await withWindow({ currentLang: 'zh' }, async () => {
      const signedOutHtml = renderToStaticMarkup(createElement(SubscriptionCardBody, {
        mode: 'gemini',
        reloadSeq: 0,
        reload: () => {},
        initialStatus: { loggedIn: false },
      }))
      expect(signedOutHtml).toContain('gemini-auth-apikey-input')
      expect(signedOutHtml).toContain('gemini-auth-host-input')
      expect(signedOutHtml).toContain('gemini-auth-apikey-save-btn')
      expect(signedOutHtml).toContain('https://aistudio.google.com/apikey')
      expect(signedOutHtml).toContain('Google AI Studio')

      const signedInHtml = renderToStaticMarkup(createElement(SubscriptionCardBody, {
        mode: 'gemini',
        reloadSeq: 0,
        reload: () => {},
        initialStatus: { loggedIn: true, account: 'AIza...8901' },
      }))
      expect(signedInHtml).toContain('gemini-auth-logout-btn')
      expect(signedInHtml).toContain('AIza...8901')
      expect(signedInHtml).not.toContain('gemini-auth-apikey-input')
    })
  })

  test('maps Gemini API Key error codes and wrapped RPC failures to localized plain-language copy', async () => {
    for (const lang of ['zh', 'en'] as const) {
      const tr = (key: string) => I18N[lang][key]
      expect(knownModelSourceErrorText('gemini_key_rejected', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_key_rejected)
      expect(knownModelSourceErrorText('gemini_api_key_empty', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_api_key_empty)
      expect(knownModelSourceErrorText('gemini_base_url_invalid', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_base_url_invalid)
      expect(knownModelSourceErrorText('gemini_region_unsupported', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_region_unsupported)
      expect(knownModelSourceErrorText('gemini_rate_limited', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_rate_limited)
      expect(knownModelSourceErrorText('gemini_not_signed_in', tr, 'gemini')).toBe(I18N[lang].auth_err_gemini_not_signed_in)
      expect(knownModelSourceErrorText('app-server rpc error -32000: gemini_network_error:dns failed', tr, 'gemini'))
        .toBe(I18N[lang].auth_err_gemini_network_error)

      await withWindow({ currentLang: lang }, () => {
        const rendered = authErrorText(
          SUBSCRIPTION_SOURCES.gemini,
          "channel 'gemini-auth:set-api-key' failed: app-server rpc error -32000: gemini_region_unsupported",
        )
        expect(rendered).toBe(I18N[lang].auth_err_gemini_region_unsupported)
      })
    }
  })

  test('renders Gemini API Key usage popover hint in both languages', () => {
    for (const lang of ['zh', 'en'] as const) {
      const html = renderUsageSnapshot(
        { mode: 'gemini', provider: { state: 'ok' } },
        {
          language: () => lang,
          tt: (key: string) => I18N[lang][key as keyof typeof I18N.en] ?? key,
        },
      )
      expect(html).toContain('Gemini API Key')
      expect(html).toContain('Google AI Studio')
    }
  })

  test('GoogleMediaBinding offers source:gemini option alongside custom entries and shows clear status hints', async () => {
    const { GoogleMediaBinding, resolveGoogleMediaBindingView } = await import('./google-media-binding')
    const { GEMINI_SOURCE_MEDIA_CREDENTIAL_ID } = await import('../../../../contracts/effective-media-models')
    const trZh = (key: string) => I18N.zh[key] ?? key

    // 1. Standalone Gemini API Key configured & bound -> first option is source:gemini, custom entry preserved, active hint on.
    const activeView = resolveGoogleMediaBindingView({
      source: 'gemini',
      model: 'gemini-nano-banana-3',
      rows: [{ id: 'custom-gem-1', name: 'My Custom Gemini', provider: 'gemini' }],
      geminiSource: { loggedIn: true, apiBase: 'https://generativelanguage.googleapis.com', apiKeyMasked: 'AIzaSy…7890' },
      credentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      savedCredentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      t: trZh,
    })
    expect(activeView.selectableOptions.map(o => o.value)).toEqual(['source:gemini', 'custom-gem-1'])
    expect(activeView.selectableOptions[0]?.label).toContain('AIzaSy…7890')
    expect(activeView.selected).toBe('source:gemini')
    expect(activeView.standaloneBoundActive).toBe(true)
    expect(activeView.standaloneBoundSignedOut).toBe(false)
    expect(activeView.standaloneBoundCustomBase).toBe(false)

    // 2. Signed out after binding source:gemini -> selected cleared, signed-out alert raised.
    const signedOutView = resolveGoogleMediaBindingView({
      source: 'gemini',
      model: 'gemini-nano-banana-3',
      rows: [{ id: 'custom-gem-1', name: 'My Custom Gemini', provider: 'gemini' }],
      geminiSource: { loggedIn: false, apiBase: '', apiKeyMasked: '' },
      credentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      savedCredentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      t: trZh,
    })
    expect(signedOutView.selectableOptions.map(o => o.value)).toEqual(['custom-gem-1'])
    expect(signedOutView.selected).toBe('')
    expect(signedOutView.standaloneBoundSignedOut).toBe(true)

    // 3. Custom non-official Base URL -> source:gemini withheld, custom-base alert raised.
    const customBaseView = resolveGoogleMediaBindingView({
      source: 'gemini',
      model: 'gemini-nano-banana-3',
      rows: [],
      geminiSource: { loggedIn: true, apiBase: 'https://proxy.example.invalid', apiKeyMasked: 'AIzaSy…7890' },
      credentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      savedCredentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID,
      t: trZh,
    })
    expect(customBaseView.selectableOptions).toEqual([])
    expect(customBaseView.standaloneBoundCustomBase).toBe(true)

    // 4. Vertex never shows source:gemini and preserves Vertex custom entries.
    const vertexView = resolveGoogleMediaBindingView({
      source: 'vertex',
      model: 'gemini-nano-banana-3',
      rows: [{ id: 'custom-vtx-1', name: 'My Vertex', provider: 'vertex' }],
      geminiSource: { loggedIn: true, apiBase: 'https://generativelanguage.googleapis.com', apiKeyMasked: 'AIzaSy…7890' },
      credentialId: 'custom-vtx-1',
      savedCredentialId: 'custom-vtx-1',
      t: trZh,
    })
    expect(vertexView.selectableOptions.map(o => o.value)).toEqual(['custom-vtx-1'])
    expect(vertexView.standaloneBoundActive).toBe(false)

    // 5. Static SSR verifies initial structure and localized help copy without crashing.
    await withWindow({
      currentLang: 'zh',
      klaus: {
        geminiAuth: {
          status: async () => ({
            loggedIn: true,
            apiKeyMasked: 'AIzaSy…7890',
            apiBase: 'https://generativelanguage.googleapis.com',
          }),
        },
        settings: {
          models: { list: async () => [] },
          imageGen: { get: async () => ({ credentialId: GEMINI_SOURCE_MEDIA_CREDENTIAL_ID }), set: async () => ({ ok: true }) },
        },
      },
    }, async () => {
      const html = renderToStaticMarkup(
        createElement(GoogleMediaBinding, {
          source: 'gemini',
          kind: 'image',
          id: 'test-img',
          model: 'gemini-nano-banana-3',
          pending: false,
        }),
      )
      expect(html).toContain('data-google-media="gemini"')
      expect(html).toContain(I18N.zh.google_media_help_gemini)
    })

    // 6. Bilingual copy keys exist in both zh and en catalogs.
    for (const key of [
      'google_media_source_gemini_option',
      'google_media_source_gemini_option_masked',
      'google_media_source_gemini_active',
      'google_media_source_gemini_unconfigured',
      'google_media_source_gemini_custom_base',
      'google_media_help_gemini',
    ] as const) {
      expect(I18N.zh[key].length).toBeGreaterThan(0)
      expect(I18N.en[key].length).toBeGreaterThan(0)
    }
  })
})
