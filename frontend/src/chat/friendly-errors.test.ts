// Envelope failures must never reach the transcript as transport jargon: the
// auth and network families get actionable localized sentences, and other
// startup failures keep their inner reason under a friendly prefix. Saved
// goal errors must also be safe to display without an envelope.
import { describe, expect, test } from 'bun:test'
import { I18N } from '../i18n/messages'
import termination from '../../../contracts/vectors/turn-termination-vectors.json'
import { friendlyErrorText, parseHostEnvelope, userFacingHostErrorText, workspaceActionErrorText } from './friendly-errors'

const ENVELOPE_AUTH =
  "channel 'session:new' failed: app-server rpc error -32000: OAuth token refresh failed"
const ENVELOPE_NETWORK =
  "channel 'chat:send' failed: app-server rpc error -32000: connection refused"
const ENVELOPE_OTHER = "channel 'session:new' failed: app-server rpc error -32000: boom"

describe('parseHostEnvelope', () => {
  test('strips the channel and rpc prefixes', () => {
    expect(parseHostEnvelope(ENVELOPE_AUTH)).toEqual({
      channel: 'session:new',
      inner: 'OAuth token refresh failed',
      enveloped: true,
    })
  })
  test('leaves plain text untouched and unenveloped', () => {
    expect(parseHostEnvelope('plain text')).toEqual({
      channel: undefined,
      inner: 'plain text',
      enveloped: false,
    })
  })
})

for (const language of ['en', 'zh'] as const) {
  const translate = (key: string) => I18N[language][key]
  test(`goal errors explain how to recover without disclosing storage details in ${language}`, () => {
    for (const { message, key } of termination.failureProjection.goalReadFailures.cases) {
      const text = friendlyErrorText(message, translate)
      expect(text).toBe(translate(key))
      expect(providerErrorText(message, 'unknown', translate)).toBe(translate(key))
      expect(text).toContain(language === 'zh' ? '重新发送' : 'resend')
    }
    const legacy = 'goal storage /private/profile: unsupported goal database schema version 12'
    for (const raw of [legacy, 'goal accounting failed: ' + legacy, "channel 'session:new' failed: app-server rpc error -32000: " + legacy]) {
      expect(friendlyErrorText(raw, translate)).toBe(translate('error_goal_storage_version'))
      expect(providerErrorText(raw, 'unknown', translate)).toBe(translate('error_goal_storage_version'))
    }
    expect(friendlyErrorText('goal turn admission failed: goal storage /private/profile: permission denied', translate))
      .toBe(translate('error_goal_storage_unavailable'))
  })
  test(`auth envelope failures map to actionable copy in ${language}`, () => {
    expect(friendlyErrorText(ENVELOPE_AUTH, translate)).toBe(translate('error_auth_expired'))
    expect(translate('error_auth_expired')).not.toContain('app-server')
  })
  test(`network envelope failures map to actionable copy in ${language}`, () => {
    expect(friendlyErrorText(ENVELOPE_NETWORK, translate)).toBe(translate('error_network_unreachable'))
  })
  test(`other startup failures keep their reason under a friendly prefix in ${language}`, () => {
    const text = friendlyErrorText(ENVELOPE_OTHER, translate)
    expect(text).toBe(translate('error_startup_generic').replace('{detail}', 'boom'))
    expect(text).not.toContain('app-server')
    expect(text).not.toContain("channel '")
    const internalWrapped = "channel 'session:new' failed: app-server rpc error -32000: administrator approval requirements failed: custom policy blocked"
    expect(friendlyErrorText(internalWrapped, translate))
      .toBe(translate('error_startup_generic').replace('{detail}', 'custom policy blocked'))
  })
  test(`bare engine strings keep their kind-based wording in ${language}`, () => {
    expect(friendlyErrorText('connection timeout', translate)).toBeUndefined()
    expect(friendlyErrorText('OAuth token refresh failed', translate)).toBeUndefined()
    expect(friendlyErrorText('some provider rejection', translate)).toBeUndefined()
  })
  test(`enveloped model, quota, rate-limit, overload, and timeout failures map to actionable copy in ${language}`, () => {
    expect(friendlyErrorText("channel 'chat:send' failed: app-server rpc error -32000: no active model", translate))
      .toBe(translate('provider_no_model'))
    expect(friendlyErrorText("channel 'chat:send' failed: app-server rpc error -32000: insufficient_quota", translate))
      .toBe(translate('provider_quota'))
    expect(friendlyErrorText("channel 'chat:send' failed: app-server rpc error -32000: HTTP 429 Too Many Requests", translate))
      .toBe(translate('provider_rate_limited'))
    expect(friendlyErrorText("channel 'chat:send' failed: app-server rpc error -32000: HTTP 503 service_unavailable", translate))
      .toBe(translate('provider_overloaded_failed'))
    expect(friendlyErrorText("channel 'chat:send' failed: app-server rpc error -32000: Request timed out", translate))
      .toBe(translate('provider_timeout'))
  })
}

;(globalThis as any).window = { addEventListener: () => {} }
const { providerErrorText } = await import('./transcript/TranscriptView')

test('providerErrorText routes envelope auth failures through the friendly copy', () => {
  const translate = (key: string) => I18N.en[key]
  expect(providerErrorText(ENVELOPE_AUTH, 'unknown', translate)).toBe(translate('error_auth_expired'))
  const qoderUnsigned = "channel 'session:new' failed: app-server rpc error -32602: not signed in to a Qoder subscription — run `klaus login qoder`"
  expect(providerErrorText(qoderUnsigned, 'unknown', key => I18N.zh[key]))
    .toBe(I18N.zh.auth_err_source_not_signed_in.replace(/\{name\}/g, I18N.zh.auth_qoder))
})

test('userFacingHostErrorText and providerErrorText strip transport envelopes for chat toast and bot store errors', async () => {
  const rawAntigravity = "channel 'chat:send' failed: app-server rpc error -32000: antigravity_model_unavailable"
  const rawCursor = "channel 'chat:send' failed: app-server rpc error -32000: cursor_model_unavailable"
  const rawGeneric = "channel 'chat:send' failed: app-server rpc error -32000: custom rejection"
  for (const language of ['en', 'zh'] as const) {
    const translate = (key: string) => I18N[language][key]
    expect(providerErrorText(rawAntigravity, undefined, translate)).toBe(translate('antigravity_model_unavailable'))
    expect(userFacingHostErrorText(new Error(rawAntigravity), translate)).toBe(translate('antigravity_model_unavailable'))
    expect(userFacingHostErrorText(rawCursor, translate)).toBe(translate('cursor_model_service_unavailable'))
    expect(providerErrorText(rawGeneric, undefined, translate)).toBe('custom rejection')
    expect(userFacingHostErrorText(rawGeneric, translate)).toBe('custom rejection')
    expect(userFacingHostErrorText(rawGeneric, translate)).not.toContain('app-server rpc error')
    expect(userFacingHostErrorText(rawGeneric, translate)).not.toContain("channel '")
  }
  const { formatBotUserFacingError } = await import('../pages/bots/store')
  const formatted = formatBotUserFacingError(new Error(rawAntigravity))
  expect(formatted).not.toContain('app-server rpc error')
  expect(formatted).not.toContain("channel '")
  expect(formatted).not.toContain('antigravity_model_unavailable')
})

test('workspaceActionErrorText localizes installation-directory guard rejections in en and zh', () => {
  for (const language of ['en', 'zh'] as const) {
    const translate = (key: string) => I18N[language][key]
    expect(workspaceActionErrorText({
      error: 'Cannot use a folder inside the Klaus installation directory because app updates may overwrite or delete files there. Choose another folder.',
      errorCode: 'workspace_inside_installation_directory',
    }, translate)).toBe(translate('workspace_installation_dir_blocked'))
    expect(workspaceActionErrorText(new Error('INSTALLATION_DIRECTORY: blocked'), translate))
      .toBe(translate('workspace_installation_dir_blocked'))
    expect(workspaceActionErrorText({ error: 'invalid path' }, translate)).toBe('invalid path')
  }
})
