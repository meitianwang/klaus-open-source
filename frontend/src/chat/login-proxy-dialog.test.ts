import { describe, expect, test } from 'bun:test'
import { DEFAULT_NETWORK_PROXY_CONFIG, shouldBypassProxyUrl } from '../../../contracts/network-proxy-settings'
import {
  buildLoginProxyPatch,
  formatLoginProxyAddress,
  isLoginProxyActive,
} from './login-proxy-dialog'

describe('login proxy dialog helpers and bypass matching', () => {
  test('formatLoginProxyAddress formats IPv4, hostname, and IPv6 endpoints cleanly', () => {
    expect(formatLoginProxyAddress('127.0.0.1', 7890)).toBe('127.0.0.1:7890')
    expect(formatLoginProxyAddress('::1', 10808)).toBe('[::1]:10808')
    expect(formatLoginProxyAddress('[::1]', 10808)).toBe('[::1]:10808')
    expect(formatLoginProxyAddress('127.0.0.1', null)).toBe('')
    expect(formatLoginProxyAddress('   ', 7890)).toBe('')
  })

  test('isLoginProxyActive distinguishes direct, incomplete manual, active manual, and detected system states', () => {
    const baseSystem = { detected: false, bypass: [], tunActive: false, tunInterfaces: [] }
    expect(isLoginProxyActive(null)).toBe(false)
    expect(
      isLoginProxyActive({
        config: { ...DEFAULT_NETWORK_PROXY_CONFIG, mode: 'direct', port: 7890 },
        system: { ...baseSystem, detected: true },
      }),
    ).toBe(false)
    expect(
      isLoginProxyActive({
        config: { ...DEFAULT_NETWORK_PROXY_CONFIG, mode: 'manual', port: null },
        system: baseSystem,
      }),
    ).toBe(false)
    expect(
      isLoginProxyActive({
        config: { ...DEFAULT_NETWORK_PROXY_CONFIG, mode: 'manual', host: '127.0.0.1', port: 7890 },
        system: baseSystem,
      }),
    ).toBe(true)
    expect(
      isLoginProxyActive({
        config: { ...DEFAULT_NETWORK_PROXY_CONFIG, mode: 'system' },
        system: baseSystem,
      }),
    ).toBe(false)
    expect(
      isLoginProxyActive({
        config: { ...DEFAULT_NETWORK_PROXY_CONFIG, mode: 'system' },
        system: { ...baseSystem, tunActive: true, tunInterfaces: ['utun4'] },
      }),
    ).toBe(true)
  })

  test('buildLoginProxyPatch validates manual host:port, extracts pasted socks5 URLs, and handles direct/system modes', () => {
    expect(
      buildLoginProxyPatch({
        mode: 'direct',
        protocol: 'http',
        address: '',
        authEnabled: false,
        username: '',
        password: '',
        clearPassword: false,
      }),
    ).toEqual({ ok: true, patch: { mode: 'direct' } })

    expect(
      buildLoginProxyPatch({
        mode: 'system',
        protocol: 'http',
        address: '',
        authEnabled: false,
        username: '',
        password: '',
        clearPassword: false,
      }),
    ).toEqual({ ok: true, patch: { mode: 'system' } })

    expect(
      buildLoginProxyPatch({
        mode: 'manual',
        protocol: 'http',
        address: '127.0.0.1',
        authEnabled: false,
        username: '',
        password: '',
        clearPassword: false,
      }),
    ).toEqual({ ok: false, errorKey: 'network_proxy_address_invalid' })

    expect(
      buildLoginProxyPatch({
        mode: 'manual',
        protocol: 'http',
        address: '127.0.0.1:99999',
        authEnabled: false,
        username: '',
        password: '',
        clearPassword: false,
      }),
    ).toEqual({ ok: false, errorKey: 'network_proxy_address_invalid' })

    expect(
      buildLoginProxyPatch({
        mode: 'manual',
        protocol: 'http',
        address: 'socks5://127.0.0.1:10808',
        authEnabled: true,
        username: 'alice',
        password: 'pw',
        clearPassword: false,
      }),
    ).toEqual({
      ok: true,
      patch: {
        mode: 'manual',
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 10808,
        authEnabled: true,
        username: 'alice',
        password: 'pw',
      },
    })

    expect(
      buildLoginProxyPatch({
        mode: 'manual',
        protocol: 'http',
        address: '127.0.0.1:7890',
        authEnabled: false,
        username: '',
        password: '',
        clearPassword: true,
      }),
    ).toEqual({
      ok: true,
      patch: {
        mode: 'manual',
        protocol: 'http',
        host: '127.0.0.1',
        port: 7890,
        authEnabled: false,
        username: '',
        clearPassword: true,
      },
    })
  })

  test('shouldBypassProxyUrl honors built-in loopback/private rules and custom domain/CIDR/port exclusions', () => {
    expect(shouldBypassProxyUrl('http://127.0.0.1:8080/api/auth/desktop/poll')).toBe(true)
    expect(shouldBypassProxyUrl('http://localhost:3000/api/client/config')).toBe(true)
    expect(shouldBypassProxyUrl('http://[::1]:4000/api/client/config')).toBe(true)
    expect(shouldBypassProxyUrl('http://192.168.1.25/api')).toBe(true)
    expect(shouldBypassProxyUrl('http://gateway.local/api')).toBe(true)
    expect(shouldBypassProxyUrl('https://auth.example.invalid/api/auth/desktop/poll')).toBe(false)

    expect(
      shouldBypassProxyUrl('https://sub.corp.example.invalid/api', ['*.corp.example.invalid']),
    ).toBe(true)
    expect(
      shouldBypassProxyUrl('https://corp.example.invalid/api', ['.corp.example.invalid']),
    ).toBe(true)
    expect(
      shouldBypassProxyUrl('http://intranet-box:8080/api', ['<local>']),
    ).toBe(true)
    expect(
      shouldBypassProxyUrl('http://198.51.100.14/api', ['198.51.100.0/24']),
    ).toBe(true)
    expect(
      shouldBypassProxyUrl('http://198.51.101.14/api', ['198.51.100.0/24']),
    ).toBe(false)
    expect(
      shouldBypassProxyUrl('https://auth.example.invalid:8443/api', ['auth.example.invalid:8443']),
    ).toBe(true)
    expect(
      shouldBypassProxyUrl('https://auth.example.invalid:9443/api', ['auth.example.invalid:8443']),
    ).toBe(false)
  })
})
