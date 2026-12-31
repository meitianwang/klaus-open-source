// Terminal provider failure wording: the projected kind selects the localized
// sentence; the raw transport text only survives where it adds the provider's
// own rejection reason.
import { describe, expect, test } from 'bun:test'
import { I18N } from '../../i18n/messages'
import billingVectors from '../../../../contracts/vectors/provider-billing-error-vectors.json'
import antigravityVectors from '../../../../contracts/vectors/antigravity-error-vectors.json'
import type { ProviderErrorDetails } from '../../../../contracts/provider-error-details'
import { renderErrorNoticeHtml } from '../error-notice'

;(globalThis as any).window = { addEventListener: () => {} }
const { providerErrorText } = await import('./TranscriptView')
const { t } = await import('../../i18n')

for (const language of ['en', 'zh'] as const) {
  test(`internal turn interruptions are actionable in ${language} without hiding ordinary errors`, () => {
    const translate = (key: string) => I18N[language][key]
    const legacy = 'index out of bounds: the len is 0 but the index is 18446744073709551615'
    for (const message of [legacy, 'An internal error interrupted this turn.']) {
      const text = providerErrorText(message, undefined, translate)
      expect(text).toContain(language === 'zh' ? '继续' : 'Continue')
      expect(text).not.toContain('184467')
    }
    for (const message of ['index out of bounds', `Build failed: ${legacy}`, 'Permission denied']) {
      expect(providerErrorText(message, undefined, translate)).toBe(message)
    }
  })

  test(`tool stream failures use readable source wording without exposing diagnostics in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    for (const code of ['trae_stream_tool_arguments_changed', 'trae_stream_tool_call_invalid', 'trae_stream_tool_index_invalid', 'trae_stream_tool_identity_changed']) {
      const diagnostics: ProviderErrorDetails = { message: code, kind: 'unknown', providerError: { message: code, code, type: 'trae_error' } }
      const before = JSON.stringify(diagnostics)
      const text = providerErrorText(code, 'unknown', translate, diagnostics)
      expect(text).toBe(translate('trae_tool_response_invalid'))
      const notice = renderErrorNoticeHtml(text)
      expect(notice).toContain(translate('trae_tool_response_invalid'))
      expect(notice).not.toContain(code)
      expect(notice).not.toContain('<details')
      expect(notice).not.toContain('<summary')
      expect(JSON.stringify(diagnostics)).toBe(before)
    }
    expect(providerErrorText('cursor_stream_tool_arguments_changed', 'unknown', translate)).toBe('cursor_stream_tool_arguments_changed')
    expect(providerErrorText('trae_unknown', 'unknown', translate)).toBe('trae_unknown')
  })
}

describe('provider error wording', () => {
  for (const language of ['en', 'zh'] as const) {
    test(`saved authentication failures remain actionable without a projected kind in ${language}`, () => {
      const translate = (key: string) => I18N[language][key]
      for (const kind of [undefined, 'unknown', 'auth']) {
        expect(providerErrorText('Authentication failed for the selected model provider.', kind, translate)).toBe(translate('provider_auth'))
      }
      expect(providerErrorText('Another source failed.', undefined, translate)).toBe('Another source failed.')
    })
  }
  for (const language of ['en', 'zh'] as const) {
    test(`billing refusals retain the correct classification and useful reason in ${language}`, () => {
      const translate = (key: string) => I18N[language][key]
      for (const row of billingVectors.cases) {
        const text = providerErrorText(row.raw, row.kind, translate, row.details as ProviderErrorDetails | undefined)
        expect(text).toBe(row.expectedRaw ? `${translate(row.expectedKey)} (${row.expectedRaw})` : translate(row.expectedKey))
        if (row.expectedKey === 'provider_payment_required') {
          expect(text).not.toContain(translate('provider_quota'))
          expect(text).toContain('402')
        }
      }
    })
  }
  test('network and quota failures read as the localized sentence, not the transport string', () => {
    expect(providerErrorText('connection timeout', 'network', t)).toBe(t('provider_network'))
    expect(providerErrorText('insufficient_quota', 'quota', t)).toBe(t('provider_quota'))
  })

  for (const language of ['en', 'zh'] as const) {
    test(`stream idle and total timeouts localize to timeout wording even in older saved network turns in ${language}`, () => {
      const translate = (key: string) => I18N[language][key]
      expect(providerErrorText('stream idle timeout: no model event for 300000ms', 'timeout', translate)).toBe(translate('provider_timeout'))
      expect(providerErrorText('stream idle timeout: no model event for 300000ms', 'network', translate)).toBe(translate('provider_timeout'))
      expect(providerErrorText('stream total timeout: model response exceeded 1200000ms', 'network', translate)).toBe(translate('provider_timeout'))
      expect(providerErrorText('upstream stalled', 'network', translate, {
        message: 'upstream stalled',
        kind: 'network',
        providerCode: 'stream_idle_timeout',
      })).toBe(translate('provider_timeout'))
    })
  }

  test('other rate-limit failures keep their existing wording', () => {
    expect(providerErrorText('Usage limit exceeded', 'rate_limit', t)).toBe('Usage limit exceeded')
  })

  test('fast mode credit refusals do not expose upstream diagnostics', () => {
    const details: ProviderErrorDetails = {
      message: 'Usage credits are required for fast mode.', kind: 'rate_limit', status: 429, requestId: 'req_fast_mode',
      providerError: { message: 'Usage credits are required for fast mode.', status: 429, requestId: 'req_fast_mode' },
    }
    const text = providerErrorText(details.message, details.kind, t, details)
    const notice = renderErrorNoticeHtml(text)
    expect(notice).not.toContain('req_fast_mode')
    expect(notice).not.toContain('Usage credits are required for fast mode')
    expect(notice).not.toContain('<details')
  })

  test('invalid_request keeps the provider rejection reason behind the localized lead-in', () => {
    expect(providerErrorText('body too large', 'invalid_request', t)).toBe(`${t('provider_invalid')} (body too large)`)
    expect(providerErrorText('', 'invalid_request', t)).toBe(t('provider_invalid'))
  })

  test('an output-limit truncation reads as the localized sentence, not the engine English', () => {
    expect(providerErrorText('the model reached its output limit before producing any text in its closing response', 'max_output', t)).toBe(t('provider_max_output'))
    expect(providerErrorText('', 'max_output', t)).toBe(t('provider_max_output'))
  })

  test('a policy refusal reads as the localized withheld explanation rather than generic empty output', () => {
    expect(providerErrorText('the model declined to respond to this request', 'withheld', t)).toBe(t('provider_withheld'))
    expect(providerErrorText('', 'withheld', t)).toBe(t('provider_withheld'))
  })

  test('unmapped kinds keep the raw message and an empty raw still localizes', () => {
    expect(providerErrorText('boom', 'unknown', t)).toBe('boom')
    expect(providerErrorText('boom', undefined, t)).toBe('boom')
    expect(providerErrorText('', 'network', t)).toBe(t('provider_network'))
  })
})

describe('Antigravity service refusal wording', () => {
  for (const language of ['en', 'zh'] as const) {
    test(`service verdicts stay understandable across turn failure kinds in ${language}`, () => {
      const translate = (key: string) => I18N[language][key]
      for (const row of antigravityVectors.cases) {
        for (const kind of ['auth', 'quota', 'invalid_request', 'unknown', undefined]) {
          const raw = `Gemini API error: ${row.code}: provider-only diagnostic context`
          const text = providerErrorText(raw, kind, translate)
          expect(text).toBe(translate(row.expectedKey))
          expect(text).not.toContain('provider-only diagnostic context')
          if (row.code === 'antigravity_model_access_denied') expect(text).not.toBe(translate('provider_auth'))
        }
      }
    })
  }
  test('unrecognized service errors retain the existing failure wording, unknown source tags localize', () => {
    expect(providerErrorText('unrecognized refusal', 'invalid_request', t)).toBe(`${t('provider_invalid')} (unrecognized refusal)`)
    for (const language of ['en', 'zh'] as const) {
      const translate = (key: string) => I18N[language][key]
      const text = providerErrorText('antigravity_new_error', 'unknown', translate)
      expect(text).toBe(translate('antigravity_error_generic'))
      expect(text).not.toContain('antigravity_new_error')
    }
  })
  test('local credential store denial selects platform-specific copy without macOS keychain prompts on Windows or Linux', () => {
    const target = globalThis as any
    const previousWindow = target.window
    try {
      for (const language of ['en', 'zh'] as const) {
        const translate = (key: string) => I18N[language][key]
        target.window = { addEventListener: () => {}, navigator: { platform: 'MacIntel' } }
        expect(providerErrorText('antigravity_local_keychain_denied', 'auth', translate)).toBe(
          translate('antigravity_local_keychain_denied'),
        )
        target.window = { addEventListener: () => {}, navigator: { platform: 'Win32' } }
        const winText = providerErrorText('antigravity_local_keychain_denied', 'auth', translate)
        expect(winText).toBe(translate('antigravity_local_keychain_denied_windows'))
        expect(winText).not.toMatch(/macOS|钥匙串|keychain/i)
        target.window = { addEventListener: () => {}, navigator: { platform: 'Linux x86_64' } }
        const linuxText = providerErrorText('antigravity_local_keychain_denied', 'auth', translate)
        expect(linuxText).toBe(translate('antigravity_local_keychain_denied_other'))
        expect(linuxText).not.toMatch(/macOS|钥匙串|keychain/i)
      }
    } finally {
      target.window = previousWindow
    }
  })
})

// A provider's raw refusal text is an upstream error document. It can carry
// internal host names, echoed headers and request ids, so the user-facing card
// says what happened and what to do; the original stays in the failure log.
describe('provider failure wording keeps the raw document out of the conversation', () => {
  test('an auth refusal reads as the localized sentence, not the gateway text', () => {
    const raw = 'Qoder upstream Forbidden: HTTP 403 Forbidden (HTML error page). Body: <html>...'
    expect(providerErrorText(raw, 'auth', t)).toBe(t('provider_auth'))
    expect(providerErrorText(raw, 'auth', t)).not.toContain('HTTP 403')
  })

  test('a timeout reads as the localized sentence too', () => {
    expect(providerErrorText('error sending request for url (https://gw/v1/chat)', 'timeout', t)).toBe(t('provider_timeout'))
  })
})


for (const language of ['en', 'zh'] as const) {
  test(`Cursor endpoint refusal remains specific for every failure kind in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    for (const kind of ['auth', 'invalid_request', 'unknown', undefined]) {
      expect(providerErrorText('OpenAI HTTP 403: cursor_inference_not_enabled (request-id: example)', kind, translate)).toBe(I18N[language].cursor_inference_not_enabled)
      expect(providerErrorText('cursor_client_metadata_missing', kind, translate)).toBe(I18N[language].cursor_import_metadata_missing)
      expect(providerErrorText('cursor_model_response_unsupported', kind, translate)).toBe(I18N[language].cursor_model_response_unsupported)
    }
    expect(providerErrorText('cursor_browser_login_expired', 'auth', translate)).toBe(I18N[language].cursor_browser_login_expired)
    expect(providerErrorText('cursor_adopted_credential_needs_reimport: token expired', 'auth', translate)).toBe(I18N[language].cursor_import_expired)
  })
}

for (const language of ['en', 'zh'] as const) {
  test(`Cursor model authorization failures preserve the valid account recovery path in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    for (const kind of ['auth', 'invalid_request', 'unknown', undefined]) {
      for (const code of ['cursor_model_authorization_failed']) {
        expect(providerErrorText(code + ': private-provider-detail', kind, translate)).toBe(translate(code))
        expect(providerErrorText(code, kind, translate)).not.toBe(translate('cursor_import_expired'))
      }
    }
  })

  test(`Cursor native service errors retain their operation classification in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    const cases = {
      cursor_native_operation_response_invalid: 'cursor_native_response_invalid',
      cursor_search_citations_unavailable: 'cursor_search_citations_unavailable',
      cursor_native_capability_not_enabled: 'cursor_native_service_unavailable',
      cursor_native_service_failed: 'cursor_native_service_failed',
      cursor_operation_limit: 'cursor_native_busy',
      cursor_operation_timed_out: 'cursor_native_timeout',
      cursor_operation_cancelled: 'cursor_native_cancelled',
    }
    for (const [code, key] of Object.entries(cases)) {
      for (const kind of ['auth', 'invalid_request', 'unknown', undefined]) {
        expect(providerErrorText(code + ': private-provider-detail', kind, translate)).toBe(translate(key))
      }
    }
  })
}

for (const language of ['en', 'zh'] as const) {
  test(`malformed tool-call and response finish reasons localize without leaking raw diagnostics in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    const rawSavedMalformed = 'Gemini generation stopped with MALFORMED_FUNCTION_CALL: Malformed function call: thought   call:default_api:bash{command: git status}'
    for (const kind of ['overloaded', 'unknown', undefined]) {
      const text = providerErrorText(rawSavedMalformed, kind, translate)
      expect(text).toBe(translate('provider_malformed_function_call'))
      const notice = renderErrorNoticeHtml(text)
      expect(notice).toContain(translate('provider_malformed_function_call'))
      expect(notice).not.toContain('MALFORMED_FUNCTION_CALL')
      expect(notice).not.toContain('default_api:bash')
    }
    expect(providerErrorText('stream stopped', 'overloaded', translate, {
      message: 'stream stopped',
      kind: 'overloaded',
      providerCode: 'FINISH_REASON_MALFORMED_FUNCTION_CALL',
    })).toBe(translate('provider_malformed_function_call'))
    expect(providerErrorText(
      'OpenAI Chat stream terminated with finish_reason=error (MALFORMED_FUNCTION_CALL)',
      'overloaded',
      translate,
    )).toBe(translate('provider_malformed_function_call'))
    expect(providerErrorText(
      'Gemini generation stopped with UNEXPECTED_TOOL_CALL: undeclared tool',
      'overloaded',
      translate,
    )).toBe(translate('provider_unexpected_tool_call'))
    expect(providerErrorText(
      'Gemini generation stopped with MALFORMED_RESPONSE: corrupt payload',
      'overloaded',
      translate,
    )).toBe(translate('provider_malformed_response'))
  })

  test(`cybersecurity and safety policy refusals localize in live and saved turns without leaking raw vendor URLs in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    const rawSavedCyber = 'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.'
    const savedDetails: ProviderErrorDetails = {
      code: 'provider_error',
      message: rawSavedCyber,
      kind: 'unknown',
      recoveryReason: 'not-retryable',
      providerError: {
        kind: 'unknown',
        message: rawSavedCyber,
        code: 'cyber_policy',
        type: 'invalid_request',
      },
    }
    for (const kind of ['unknown', 'withheld', undefined]) {
      const text = providerErrorText(rawSavedCyber, kind, translate, savedDetails)
      expect(text).toBe(translate('provider_cyber_policy'))
      expect(text).not.toContain('Daybreak')
      expect(text).not.toContain('platform.openai.com')
      expect(providerErrorText(rawSavedCyber, kind, translate)).toBe(translate('provider_cyber_policy'))
    }
    expect(providerErrorText('blocked by safeguard', 'withheld', translate, {
      message: 'blocked by safeguard',
      kind: 'withheld',
      providerCode: 'cyber_policy',
    })).toBe(translate('provider_cyber_policy'))
    for (const code of ['bio_policy', 'bio_policy_violation', 'misalignment_policy_violation', 'content_policy_violation', 'content_filter', 'prohibited_content', 'cursor_content_filter']) {
      expect(providerErrorText(code, 'unknown', translate, {
        message: code,
        kind: 'unknown',
        providerCode: code,
      })).toBe(translate('provider_withheld'))
    }
    expect(providerErrorText('cursor_content_filter: filtered', 'unknown', translate)).toBe(translate('provider_withheld'))
    // Ordinary user or tool error strings that merely mention security words stay untouched.
    expect(providerErrorText('Build failed: cybersecurity risk check exited with code 1', 'unknown', translate))
      .toBe('Build failed: cybersecurity risk check exited with code 1')
  })

  test(`common failed-turn categories explain the cause and next step in ${language}`, () => {
    const translate = (key: string) => I18N[language][key]
    const nextStepPattern = language === 'zh'
      ? /重试|继续|切换|重新登录|检查|设置|选择/
      : /retry|try again|continue|switch|sign in|check|settings|choose|shorten|remove/i

    // Every actionable provider failure key names both what went wrong and what to do next.
    for (const key of [
      'chat_error_generic',
      'provider_no_model',
      'provider_rate_limited',
      'provider_overloaded_failed',
      'provider_bad_gateway_failed',
      'provider_quota',
      'provider_network',
      'provider_auth',
      'provider_timeout',
      'provider_invalid',
      'provider_request_too_large',
      'provider_prompt_too_long',
      'provider_max_output',
    ]) {
      expect(translate(key)).toMatch(nextStepPattern)
    }

    // No available model
    expect(providerErrorText('model_unavailable', 'invalid_request', translate)).toBe(translate('provider_no_model'))
    expect(providerErrorText('No active model provider configured', 'unknown', translate)).toBe(translate('provider_no_model'))
    expect(providerErrorText('model unavailable', 'unknown', translate, { message: 'model unavailable', code: 'no_model' })).toBe(translate('provider_no_model'))

    // Terminal rate limit and service overload (distinct from live auto-retry wording)
    expect(providerErrorText('', 'rate_limit', translate)).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('HTTP 429 Too Many Requests', 'rate_limit', translate)).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('rate_limit_exceeded (request-id: req_429)', 'rate_limit', translate)).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('upstream failed', 'unknown', translate, { message: 'upstream failed', status: 429 })).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('', 'overloaded', translate)).toBe(translate('provider_overloaded_failed'))
    expect(providerErrorText('upstream unavailable', 'overloaded', translate)).toBe(translate('provider_overloaded_failed'))
    expect(providerErrorText('upstream failed', 'unknown', translate, { message: 'upstream failed', status: 503 })).toBe(translate('provider_overloaded_failed'))
    expect(providerErrorText('upstream failed', 'bad_gateway', translate)).toBe(translate('provider_bad_gateway_failed'))
    expect(providerErrorText('upstream failed', 'overloaded', translate, { message: 'upstream failed', status: 502 })).toBe(translate('provider_bad_gateway_failed'))
    expect(providerErrorText('upstream failed', 'unknown', translate, { message: 'upstream failed', status: 502 })).toBe(translate('provider_bad_gateway_failed'))
    expect(providerErrorText('HTTP 502 Bad Gateway', 'unknown', translate)).toBe(translate('provider_bad_gateway_failed'))
    expect(providerErrorText('upstream failed', 'unknown', translate, { message: 'upstream failed', status: 401 })).toBe(translate('provider_auth'))
    expect(providerErrorText('upstream failed', 'unknown', translate, { message: 'upstream failed', status: 504 })).toBe(translate('provider_timeout'))

    // Synthetic empty-message fallbacks from the host projector
    expect(providerErrorText('Engine error (internal)', 'unknown', translate)).toBe(translate('chat_error_generic'))
    expect(providerErrorText('Engine error (provider_error)', 'unknown', translate)).toBe(translate('chat_error_generic'))
    expect(providerErrorText('Engine error (rate_limit)', 'rate_limit', translate)).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('Engine error (timeout)', 'unknown', translate)).toBe(translate('provider_timeout'))

    // Unenveloped unknown-kind failure prose
    expect(providerErrorText('OAuth token refresh failed', 'unknown', translate)).toBe(translate('error_auth_expired'))
    expect(providerErrorText('HTTP 401 invalid_api_key', 'unknown', translate)).toBe(translate('provider_auth'))
    expect(providerErrorText('insufficient_quota', 'unknown', translate)).toBe(translate('provider_quota'))
    expect(providerErrorText('HTTP 429 Too Many Requests', 'unknown', translate)).toBe(translate('provider_rate_limited'))
    expect(providerErrorText('HTTP 503 service_unavailable', 'unknown', translate)).toBe(translate('provider_overloaded_failed'))
    expect(providerErrorText('Request timed out', 'unknown', translate)).toBe(translate('provider_timeout'))
    expect(providerErrorText('ECONNREFUSED', 'unknown', translate)).toBe(translate('provider_network'))
  })
}
