export type ClientPlatformFamily = 'macos' | 'windows' | 'other'

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

export function detectClientPlatform(platformHint?: string): ClientPlatformFamily {
  const win = (globalThis as {
    window?: {
      klausPlatform?: string
      klaus?: { platform?: string }
      navigator?: { platform?: string; userAgent?: string }
    }
  }).window
  const raw = (
    nonEmpty(platformHint)
    ?? nonEmpty(win?.klausPlatform)
    ?? nonEmpty(win?.klaus?.platform)
    ?? nonEmpty(win?.navigator?.platform)
    ?? nonEmpty(win?.navigator?.userAgent)
    ?? nonEmpty(globalThis.navigator?.platform)
    ?? nonEmpty(globalThis.navigator?.userAgent)
    ?? nonEmpty((globalThis as { process?: { platform?: string } }).process?.platform)
    ?? ''
  ).toLowerCase()
  if (raw.includes('win')) return 'windows'
  if (raw.includes('mac') || raw.includes('darwin') || raw.includes('iphone') || raw.includes('ipad')) return 'macos'
  return 'other'
}

const ANTIGRAVITY_ERROR_KEYS = new Set([
  'antigravity_proxy_blocked',
  'antigravity_local_not_found',
  'antigravity_local_unreadable',
  'antigravity_auth_method_unsupported',
  'antigravity_local_keychain_denied',
  'antigravity_local_platform_unsupported',
  'antigravity_model_access_denied',
  'antigravity_model_not_offered',
  'antigravity_model_unlisted',
  'antigravity_quota_exhausted',
  'antigravity_request_rejected',
  'antigravity_region_unsupported',
  'antigravity_account_disabled',
  'antigravity_account_restricted',
  'antigravity_verification_required',
  'antigravity_permission_denied',
  'antigravity_egress_unavailable',
  'antigravity_auth_required',
  'antigravity_login_expired',
  'antigravity_refresh_unavailable',
  'antigravity_rate_limited',
  'antigravity_service_unavailable',
  'antigravity_response_timeout',
  'model_context_window_exceeded',
  'antigravity_transport_unavailable',
  'antigravity_request_cancelled',
  'antigravity_credential_changed',
  'antigravity_not_signed_in',
  'antigravity_response_too_large',
  'antigravity_response_interrupted',
  'antigravity_response_invalid',
  'antigravity_request_invalid',
  'antigravity_model_invalid',
  'antigravity_endpoint_invalid',
  'antigravity_catalog_timeout',
  'antigravity_catalog_invalid',
  'antigravity_stream_invalid',
  'antigravity_stream_incomplete',
  'antigravity_tool_choice_unsupported',
  'antigravity_thinking_level_unsupported',
  'antigravity_model_unavailable',
  'antigravity_model_purpose_unsupported',
  'antigravity_capability_unavailable',
  'antigravity_refresh_invalid',
  'antigravity_store_unavailable',
  'antigravity_store_invalid',
  'antigravity_account_limit_reached',
])

/** Stable service verdicts retain their meaning in live and saved turn failures. */
export function knownAntigravityErrorText(error: unknown, translate: (key: string) => string): string | undefined {
  const raw = typeof error === 'string' ? error.trim() : ''
  const codes = raw.toLowerCase().match(/\b(antigravity_[a-z0-9_]+|model_context_window_exceeded)\b/g) ?? []
  const code = codes.find(value => ANTIGRAVITY_ERROR_KEYS.has(value))
  if (code === 'antigravity_local_keychain_denied') {
    const platform = detectClientPlatform()
    return translate(
      platform === 'windows'
        ? 'antigravity_local_keychain_denied_windows'
        : platform === 'macos'
          ? 'antigravity_local_keychain_denied'
          : 'antigravity_local_keychain_denied_other',
    )
  }
  if (code) return translate(code)
  // A service tag this build does not know yet must still read as a localized
  // Antigravity failure instead of leaking the machine code into the turn.
  return codes.some(value => value.startsWith('antigravity_')) ? translate('antigravity_error_generic') : undefined
}
