import { describe, expect, test } from 'bun:test'
import {
  ALL_BUILTIN_MODEL_SOURCES,
  DEFAULT_NETWORK_PROXY_CONFIG,
  DOMESTIC_MODEL_SOURCES,
  DUAL_SITE_MODEL_SOURCES,
  OVERSEAS_MODEL_SOURCES,
  defaultUseProxyForCustomEndpoint,
  defaultUseProxyForSource,
  effectiveUseProxyForSource,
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
    expect(summarizeBuiltinSourcesProxy(baseConfig, new Set())).toEqual({ proxied: 5, direct: 9 })
    expect(summarizeBuiltinSourcesProxy(baseConfig, new Set(['bailian', 'kimi']))).toEqual({ proxied: 7, direct: 7 })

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
