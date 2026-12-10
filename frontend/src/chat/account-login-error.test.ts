import { describe, expect, test } from 'bun:test'
import { accountLoginErrorText } from './account-login-error'

const t = (key: string): string => ({
  login_service_unavailable: 'The sign-in service is temporarily unavailable. Please try again.',
  login_server_unreachable: 'We could not reach the Klaus sign-in server. Check your network and try again.',
  login_timed_out: 'Sign-in took too long and was cancelled. Please try again.',
  login_poll_forbidden: 'Your network blocked the sign-in check for Klaus ({region}). Try another network or check your proxy and firewall settings.',
  login_poll_rejected: 'The sign-in server rejected this attempt. Please try again.',
  login_invalid_payload: 'The sign-in server sent an unexpected response. Please try again.',
  login_unknown_error: 'Please try again.',
  cloud_region_domestic: 'China',
  cloud_region_international: 'International',
}[key] || key)

describe('account login error copy', () => {
  test('maps a transient gateway failure to product copy', () => {
    expect(accountLoginErrorText('login_service_unavailable', t)).toBe(
      'The sign-in service is temporarily unavailable. Please try again.',
    )
  })

  test('maps transport, timeout and payload failures to product copy', () => {
    expect(accountLoginErrorText('login_server_unreachable', t)).toBe(
      'We could not reach the Klaus sign-in server. Check your network and try again.',
    )
    expect(accountLoginErrorText('login_timed_out', t)).toBe(
      'Sign-in took too long and was cancelled. Please try again.',
    )
    expect(accountLoginErrorText('login_invalid_payload', t)).toBe(
      'The sign-in server sent an unexpected response. Please try again.',
    )
  })

  test('separates a network-blocked poll from a plain server rejection without exposing domains', () => {
    const domesticText = accountLoginErrorText('login_poll_rejected:403:forbidden', t, 'https://klaus-ai.cn')
    expect(domesticText).toBe(
      'Your network blocked the sign-in check for Klaus (China). Try another network or check your proxy and firewall settings.',
    )
    expect(domesticText).not.toContain('klaus-ai.cn')

    const internationalText = accountLoginErrorText('login_poll_rejected:403', t, 'https://klaus-ai.site')
    expect(internationalText).toBe(
      'Your network blocked the sign-in check for Klaus (International). Try another network or check your proxy and firewall settings.',
    )
    expect(internationalText).not.toContain('klaus-ai.site')

    expect(accountLoginErrorText('login_poll_rejected:401', t)).toBe(
      'The sign-in server rejected this attempt. Please try again.',
    )
  })

  test('never shows a raw host string and has an empty fallback', () => {
    expect(accountLoginErrorText('login returned invalid payload', t)).toBe('Please try again.')
    expect(accountLoginErrorText(undefined, t)).toBe('Please try again.')
  })
})
