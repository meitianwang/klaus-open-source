import { describe, expect, test } from 'bun:test'
import {
  ALL_BUILTIN_MODEL_SOURCES,
  DEFAULT_NETWORK_PROXY_CONFIG,
  DOMESTIC_MODEL_SOURCES,
  DUAL_SITE_MODEL_SOURCES,
  OVERSEAS_MODEL_SOURCES,
  allowsEmptyApiKeyForCustomEndpoint,
  defaultUseProxyForCustomEndpoint,
  defaultUseProxyForSource,
  effectiveUseProxyForSource,
  isLocalOrPrivateEndpointUrl,
  normalizeBypassList,
  isSupportedOverseasRegion,

  normalizeNetworkProxyConfig,
  parsePastedProxyInput,
} from '../../../../contracts/network-proxy-settings'
import { I18N } from '../../i18n/messages'
import { NAV_SETTINGS_TABS } from '../../../../main/services/klaus-control/catalog'
import { filterNavEntries, NAV_ENTRIES } from './settings-nav-entries'
import {
  DOMESTIC_AND_DUAL_MODEL_SOURCES,
  applyOptimisticProxyPatch,
  buildGroupOverrideMap,
  formatAddressField,
  resolveModeOnEnable,
  sortSourcesConnectedFirst,
  summarizeBuiltinSourcesProxy,
  summarizeCustomModelsProxy,
} from './network-proxy-card'
import {
  buildProxyFixPrompt,
  evaluateNetworkProxyTest,
  formatSourceMetricLine,
  handoffProxyIssueToKlaus,
  resolveSourceStripTone,
} from './network-proxy-diagnostics'

describe('network proxy contracts and settings helpers', () => {
  test('parses plain host:port, IPv6, HTTP, SOCKS5, and authenticated URLs', () => {
    expect(parsePastedProxyInput('127.0.0.1:7890')).toEqual({
      host: '127.0.0.1',
      port: 7890,
    })
    expect(parsePastedProxyInput('socks5://127.0.0.1:10808')).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 10808,
    })
    expect(parsePastedProxyInput('socks5h://127.0.0.1:1080')).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 1080,
    })
    expect(parsePastedProxyInput('[::1]:7897')).toEqual({
      host: '[::1]',
      port: 7897,
    })

    const userPart = ['proxy', 'user'].join('-')
    const secretPart = ['s3c', 'ret!'].join('')
    const dynamicUrl = ['socks5://', encodeURIComponent(userPart), ':', encodeURIComponent(secretPart), '@127.0.0.1:10809'].join('')
    expect(parsePastedProxyInput(dynamicUrl)).toEqual({
      protocol: 'socks5',
      host: '127.0.0.1',
      port: 10809,
      username: userPart,
      password: secretPart,
    })
  })

  test('smart defaults route overseas sources via proxy and domestic sources direct', () => {
    for (const source of OVERSEAS_MODEL_SOURCES) {
      expect(defaultUseProxyForSource(source)).toBe(true)
    }
    for (const source of DOMESTIC_MODEL_SOURCES) {
      expect(defaultUseProxyForSource(source)).toBe(false)
    }
    for (const source of DUAL_SITE_MODEL_SOURCES) {
      expect(defaultUseProxyForSource(source, [])).toBe(false)
      expect(defaultUseProxyForSource(source, [source])).toBe(true)
    }

    expect(defaultUseProxyForSource('trae')).toBe(false)

    const baseConfig = normalizeNetworkProxyConfig({ mode: 'manual', host: '127.0.0.1', port: 7890 })
    expect(summarizeBuiltinSourcesProxy(baseConfig, new Set())).toEqual({ proxied: 6, direct: 9 })
    expect(summarizeBuiltinSourcesProxy(baseConfig, new Set(['bailian', 'kimi']))).toEqual({ proxied: 8, direct: 7 })

    const directConfig = normalizeNetworkProxyConfig({ ...baseConfig, mode: 'direct' })
    for (const source of ALL_BUILTIN_MODEL_SOURCES) {
      expect(effectiveUseProxyForSource(directConfig, source, ['bailian'])).toBe(false)
    }
  })

  test('smart defaults classify custom model endpoints accurately', () => {
    expect(defaultUseProxyForCustomEndpoint('')).toBe(true)
    expect(defaultUseProxyForCustomEndpoint('https://api.anthropic.com')).toBe(true)
    expect(defaultUseProxyForCustomEndpoint('https://api.openai.com/v1')).toBe(true)
    expect(defaultUseProxyForCustomEndpoint('https://api.moonshot.ai/anthropic')).toBe(true)
    expect(defaultUseProxyForCustomEndpoint('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(true)

    expect(defaultUseProxyForCustomEndpoint('https://api.deepseek.com/anthropic')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('https://api.moonshot.cn/anthropic')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('https://ark.cn-beijing.volces.com/api/v3')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('http://localhost:11434/v1')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('http://127.0.0.1:8080/v1')).toBe(false)
    expect(defaultUseProxyForCustomEndpoint('http://192.168.1.20:8000/v1')).toBe(false)

    expect(
      summarizeCustomModelsProxy([
        { baseUrl: 'https://api.anthropic.com' },
        { baseUrl: 'https://api.deepseek.com/anthropic' },
        { baseUrl: 'https://api.deepseek.com/anthropic', useProxy: true },
      ]),
    ).toEqual({ total: 3, proxied: 2, direct: 1 })
  })

  test('connected-first ordering, group overrides, bypass normalization, and address formatting', () => {
    const ordered = sortSourcesConnectedFirst(
      OVERSEAS_MODEL_SOURCES,
      new Set(['antigravity', 'kiro']),
    )
    expect(ordered.slice(0, 2)).toEqual(['antigravity', 'kiro'])
    expect(ordered).toHaveLength(OVERSEAS_MODEL_SOURCES.length)

    const allDirectOverseas = buildGroupOverrideMap({}, OVERSEAS_MODEL_SOURCES, false, new Set())
    expect(Object.keys(allDirectOverseas)).toHaveLength(OVERSEAS_MODEL_SOURCES.length)
    const restoredOverseas = buildGroupOverrideMap(allDirectOverseas, OVERSEAS_MODEL_SOURCES, true, new Set())
    expect(restoredOverseas).toEqual({})

    const intlSet = new Set(['bailian'])
    const allDirectDomestic = buildGroupOverrideMap({}, DOMESTIC_AND_DUAL_MODEL_SOURCES, false, intlSet)
    expect(allDirectDomestic).toEqual({ bailian: false })

    expect(normalizeBypassList('*.corp.example.com, 100.64.0.0/10\n*.corp.example.com')).toEqual([
      '*.corp.example.com',
      '100.64.0.0/10',
    ])
    expect(formatAddressField('127.0.0.1', null)).toBe('')
    expect(formatAddressField('127.0.0.1', 7890)).toBe('127.0.0.1:7890')
    expect(formatAddressField('::1', 1080)).toBe('[::1]:1080')
    expect(resolveModeOnEnable({ port: null }, null)).toBe('system')
    expect(resolveModeOnEnable({ port: 7897 }, null)).toBe('manual')
    expect(resolveModeOnEnable({ port: 7897 }, 'system')).toBe('system')
    expect(resolveModeOnEnable({ port: null }, 'manual')).toBe('manual')
    expect(DEFAULT_NETWORK_PROXY_CONFIG.terminal).toBe(false)
    expect(DEFAULT_NETWORK_PROXY_CONFIG.browserAndSearch).toBe(true)
    expect(DEFAULT_NETWORK_PROXY_CONFIG.channels).toBe(true)
  })

  test('bilingual en and zh catalogs define every network proxy and model network key', () => {
    const enDict = I18N.en
    const zhDict = I18N.zh
    const requiredKeys = Object.keys(enDict).filter(
      key => key.startsWith('network_proxy_') || key.startsWith('model_network_') || key === 'model_field_network',
    )
    expect(requiredKeys.length).toBeGreaterThanOrEqual(45)
    for (const key of requiredKeys) {
      expect(typeof enDict[key]).toBe('string')
      expect(enDict[key]!.length).toBeGreaterThan(0)
      expect(typeof zhDict[key]).toBe('string')
      expect(zhDict[key]!.length).toBeGreaterThan(0)
    }
    expect(NAV_SETTINGS_TABS).toContain('networkProxy')
    const proxyEntry = NAV_ENTRIES.find(entry => entry.stab === 'networkProxy')!
    expect(filterNavEntries(NAV_ENTRIES, '代理', key => zhDict[key] ?? key)).toContain(proxyEntry)
    expect(filterNavEntries(NAV_ENTRIES, 'proxy', key => enDict[key] ?? key)).toContain(proxyEntry)
    expect(filterNavEntries(NAV_ENTRIES, '代理', key => zhDict[key] ?? key).some(entry => entry.stab === 'engineWeb')).toBe(false)
  })
})

test('protection defaults on and lists supported exit regions', () => {
  expect(DEFAULT_NETWORK_PROXY_CONFIG.failClosed).toBe(true)
  expect(normalizeNetworkProxyConfig({ failClosed: false }).failClosed).toBe(false)
  for (const region of ['US', 'JP', 'SG']) expect(isSupportedOverseasRegion(region)).toBe(true)
  for (const region of ['CN', 'HK', 'MO']) expect(isSupportedOverseasRegion(region)).toBe(false)
  for (const locale of ['en', 'zh'] as const) {
    for (const key of ['antigravity_proxy_blocked', 'proxy_guard_blocked']) expect(I18N[locale][key]).toBeTruthy()
  }
})

test('optimistic proxy patch updates failClosed, toggles, and guard banner without bounce', () => {
  const initial = {
    ok: true as const,
    config: normalizeNetworkProxyConfig({ mode: 'system', failClosed: true }),
    system: { detected: true, protocol: 'http' as const, host: '127.0.0.1', port: 7897, bypass: [], tunActive: false, tunInterfaces: [] },
    protection: { failClosed: true, armed: true, blocked: true, reason: 'proxy_disconnected' as const },
    connectedSources: { subscription: true },
    internationalSources: [],
  }

  const disabledFailClosed = applyOptimisticProxyPatch(initial, { failClosed: false })
  expect(disabledFailClosed.config.failClosed).toBe(false)
  expect(disabledFailClosed.protection?.blocked).toBe(false)

  const toggledMasterOff = applyOptimisticProxyPatch(initial, { mode: 'direct' })
  expect(toggledMasterOff.config.mode).toBe('direct')
  expect(toggledMasterOff.protection?.blocked).toBe(false)

  const toggledSource = applyOptimisticProxyPatch(initial, { sourceOverrides: { subscription: false, codex: null } })
  expect(toggledSource.config.sourceOverrides).toEqual({ subscription: false })
  expect(toggledSource.protection?.blocked).toBe(true)
})

describe('network proxy diagnostics, 4-state verdicts, and Fix with Klaus handoff', () => {
  const tZh = (key: string) => I18N.zh[key] ?? key
  const tEn = (key: string) => I18N.en[key] ?? key

  test('bilingual catalogs cover all proxy_ keys and drop retired embedded-login claims', () => {
    for (const key of Object.keys(I18N.en).filter(k => k.startsWith('proxy_'))) {
      expect(I18N.en[key]).toBeTruthy()
      expect(I18N.zh[key]).toBeTruthy()
    }
    expect(I18N.en['proxy_check_oauthWindowProtected']).toBeUndefined()
    expect(I18N.zh['proxy_check_oauthWindowProtected']).toBeUndefined()
    expect(I18N.zh['proxy_source_protected']).not.toContain('受控登录')
    expect(I18N.en['proxy_source_protected']!.toLowerCase()).not.toContain('isolated login')
  })

  test('isolates Antigravity from claude.ai and distinguishes all 4 verdict states', () => {
    const antigravityClean = evaluateNetworkProxyTest(
      {
        ok: true,
        focusSource: 'antigravity',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 320,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription', domain: 'claude.ai', kind: 'auth', status: 'unsupported_region', exitCountry: 'CN', baselineCountry: 'US' },
          { source: 'antigravity', domain: 'accounts.google.com', kind: 'auth', status: 'ok', httpStatus: 302 },
        ],
        sources: [{ source: 'antigravity', domain: 'cloudcode-pa.googleapis.com', ok: true, latencyMs: 280, status: 404 }],
      },
      'antigravity',
      tZh,
      'zh',
    )
    expect(antigravityClean.tone).toBe('ok')
    expect(antigravityClean.hasIssue).toBe(false)
    expect(antigravityClean.findings).toHaveLength(0)

    const claudeUnsupported = evaluateNetworkProxyTest(
      {
        ok: true,
        focusSource: 'subscription',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 410,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription', domain: 'claude.ai', kind: 'auth', status: 'unsupported_region', exitCountry: 'CN', baselineCountry: 'US' },
        ],
        sources: [{ source: 'subscription', domain: 'api.anthropic.com', ok: true, latencyMs: 390, status: 405 }],
      },
      'subscription',
      tZh,
      'zh',
    )
    expect(claudeUnsupported.tone).toBe('warn')
    expect(claudeUnsupported.findings[0]?.message).toContain('claude.ai')
    expect(claudeUnsupported.findings[0]?.message).toContain('CN')
    expect(claudeUnsupported.findings[0]?.message).toContain('US')

    const claudeCrossRegion = evaluateNetworkProxyTest(
      {
        ok: true,
        focusSource: 'subscription',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 410,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription', domain: 'claude.ai', kind: 'auth', status: 'cross_region', exitCountry: 'JP', baselineCountry: 'US' },
        ],
        sources: [{ source: 'subscription', domain: 'api.anthropic.com', ok: true, latencyMs: 390, status: 405 }],
      },
      'subscription',
      tZh,
      'zh',
    )
    expect(claudeCrossRegion.tone).toBe('warn')
    expect(claudeCrossRegion.findings[0]?.message).toContain('claude.ai')
    expect(claudeCrossRegion.findings[0]?.message).toContain('JP')
    expect(claudeCrossRegion.findings[0]?.message).toContain('均为受支持地区')

    const claudeTimeout = evaluateNetworkProxyTest(
      {
        ok: true,
        focusSource: 'subscription',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 410,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription', domain: 'claude.ai', kind: 'auth', status: 'timeout', error: 'Request timed out' },
        ],
        sources: [{ source: 'subscription', domain: 'api.anthropic.com', ok: true, latencyMs: 390, status: 405 }],
      },
      'subscription',
      tZh,
      'zh',
    )
    expect(claudeTimeout.tone).toBe('error')
    expect(claudeTimeout.findings[0]?.message).toContain('claude.ai')
    expect(claudeTimeout.findings[0]?.message).toContain('超时')

    const googleBlocked = evaluateNetworkProxyTest(
      {
        ok: true,
        focusSource: 'antigravity',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 350,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'antigravity', domain: 'accounts.google.com', kind: 'auth', status: 'blocked', httpStatus: 403 },
        ],
        sources: [{ source: 'antigravity', domain: 'cloudcode-pa.googleapis.com', ok: true, latencyMs: 300, status: 404 }],
      },
      'antigravity',
      tEn,
      'en',
    )
    expect(googleBlocked.tone).toBe('error')
    expect(googleBlocked.findings[0]?.message).toContain('accounts.google.com')
    expect(googleBlocked.findings[0]?.message).toContain('403')

    const networkPageCheck = evaluateNetworkProxyTest(
      {
        ok: true,
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 500,
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription', domain: 'claude.ai', kind: 'auth', status: 'unsupported_region', exitCountry: 'CN', baselineCountry: 'US' },
        ],
        sources: [],
      },
      'networkProxy',
      tZh,
      'zh',
    )
    expect(networkPageCheck.findings[0]?.message).toContain('claude.ai')
    expect(networkPageCheck.findings[0]?.message).not.toContain('网页授权域名')
  })

  test('links top status dot tone to check results and formats clear metric lines without bare checkmark', () => {
    expect(resolveSourceStripTone({ blocked: true, active: true, tun: false, summary: null })).toBe('error')
    expect(resolveSourceStripTone({ blocked: false, active: true, tun: false, summary: { tone: 'warn', findings: [], hasIssue: true } })).toBe('warn')
    expect(resolveSourceStripTone({ blocked: false, active: true, tun: false, summary: { tone: 'error', findings: [], hasIssue: true } })).toBe('error')
    expect(resolveSourceStripTone({ blocked: false, active: true, tun: false, summary: { tone: 'ok', findings: [], hasIssue: false } })).toBe('ok')
    expect(resolveSourceStripTone({ blocked: false, active: false, tun: false, summary: { tone: 'ok', findings: [], hasIssue: false } })).toBe('warn')

    const metric = formatSourceMetricLine(
      'antigravity',
      {
        ok: true,
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 998,
        exitCountry: 'US',
        sources: [{ source: 'antigravity', domain: 'cloudcode-pa.googleapis.com', ok: true, latencyMs: 420 }],
      },
      tZh,
      'zh',
    )
    expect(metric).toContain('US')
    expect(metric).toContain('998 ms')
    expect(metric).toContain('Antigravity API 正常')
    expect(metric).not.toContain('✓')
  })

  test('enforces strict local/private endpoint boundary for keyless custom OpenAI-compatible models', () => {
    for (const url of [
      'http://localhost:11434/v1',
      'http://LOCALHOST./v1',
      'http://ollama.localhost:11434/v1',
      'http://localhost.localdomain:8080/v1',
      'http://mac-studio.local:1234/v1',
      'http://127.0.0.1:11434/v1',
      'http://127.0.0.2:8080/v1',
      'http://0.0.0.0:8000/v1',
      'http://[::1]:11434/v1',
      'http://[::]:8000/v1',
      'http://10.0.0.5:8000/v1',
      'http://172.16.0.1:8000/v1',
      'http://172.31.255.254:8000/v1',
      'http://192.168.1.50:1234/v1',
      'http://169.254.1.10:8080/v1',
      'https://[fd00::1]:8443/v1',
      'http://[fe80::1]:8080/v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
      'http://[::ffff:192.168.1.2]:11434/v1',
    ]) {
      expect(isLocalOrPrivateEndpointUrl(url)).toBe(true)
      expect(allowsEmptyApiKeyForCustomEndpoint('openai', url)).toBe(true)
      expect(allowsEmptyApiKeyForCustomEndpoint('anthropic', url)).toBe(false)
    }

    for (const url of [
      '',
      'localhost:11434/v1',
      'file:///etc/passwd',
      'ftp://127.0.0.1:21/v1',
      'https://api.openai.com/v1',
      'https://fc.example.com/v1',
      'https://fd.example.com/v1',
      'https://localhost.example.com/v1',
      'http://127.0.0.1.nip.io:8080/v1',
      'http://172.32.0.1:8000/v1',
      'http://100.64.0.1:8000/v1',
      'http://8.8.8.8:8000/v1',
      'http://[2001:db8::1]:8000/v1',
      'http://[::ffff:8.8.8.8]:8000/v1',
    ]) {
      expect(isLocalOrPrivateEndpointUrl(url)).toBe(false)
      expect(allowsEmptyApiKeyForCustomEndpoint('openai', url)).toBe(false)
    }

    expect(I18N.zh.model_api_key_local_optional_hint).toBeTruthy()
    expect(I18N.en.model_api_key_local_optional_hint).toBeTruthy()
  })

  test('Fix with Klaus closes settings, starts a new chat, and submits full diagnostic context', () => {
    const prevWindow = (globalThis as { window?: unknown }).window
    let closedSettings = 0
    let startedNewChat = 0
    const submitted: string[] = []
    const toasts: string[] = []
    try {
      ;(globalThis as { window?: unknown }).window = {
        currentLang: 'zh',
        closeSettings: () => { closedSettings += 1 },
        klausComposer: {
          startNewChat: () => { startedNewChat += 1 },
          submit: async (text: string) => { submitted.push(text) },
        },
        showToast: (msg: string) => { toasts.push(msg) },
      }
      const snapshot = {
        ok: true as const,
        config: normalizeNetworkProxyConfig({ mode: 'manual', protocol: 'http', host: '127.0.0.1', port: 7897, failClosed: true }),
        system: { detected: false, bypass: [], tunActive: false, tunInterfaces: [] },
        protection: { failClosed: true, armed: true, blocked: false },
        connectedSources: { subscription: true },
        internationalSources: [],
      }
      const result = {
        ok: true,
        focusSource: 'subscription',
        effectiveProxyUrl: 'http://127.0.0.1:7897',
        latencyMs: 420,
        exitIp: '198.51.100.42',
        exitCountry: 'US',
        regionSupported: true,
        domainChecks: [
          { source: 'subscription' as const, domain: 'claude.ai', kind: 'auth' as const, status: 'unsupported_region' as const, exitCountry: 'CN', baselineCountry: 'US' },
        ],
        sources: [{ source: 'subscription', domain: 'api.anthropic.com', ok: true, latencyMs: 380 }],
      }

      const ok = handoffProxyIssueToKlaus({ target: 'subscription', snapshot, result, t: tZh, locale: 'zh' })
      expect(ok).toBe(true)
      expect(closedSettings).toBe(1)
      expect(startedNewChat).toBe(1)
      expect(submitted).toHaveLength(1)
      expect(submitted[0]).toContain('Claude Code')
      expect(submitted[0]).toContain('HTTP 127.0.0.1:7897')
      expect(submitted[0]).toContain('claude.ai')
      expect(submitted[0]).toContain('CN')
      expect(submitted[0]).toContain('US')
      expect(submitted[0]).toContain('Clash')

      const enPrompt = buildProxyFixPrompt({ target: 'antigravity', snapshot, result: { ...result, focusSource: 'antigravity', domainChecks: [{ source: 'antigravity', domain: 'accounts.google.com', kind: 'auth', status: 'blocked', httpStatus: 403 }] }, locale: 'en' })
      expect(enPrompt).toContain('Antigravity')
      expect(enPrompt).toContain('accounts.google.com')
      expect(enPrompt).toContain('403')

      // Fallback toast when composer is unavailable
      ;(globalThis as { window?: unknown }).window = {
        showToast: (msg: string) => { toasts.push(msg) },
      }
      expect(handoffProxyIssueToKlaus({ target: 'networkProxy', snapshot, result, t: tZh, locale: 'zh' })).toBe(false)
      expect(toasts).toEqual([tZh('proxy_fix_unavailable')])
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
