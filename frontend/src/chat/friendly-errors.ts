// User-facing wording for host envelope failures. The transport prefixes
// ("channel 'x' failed: app-server rpc error -32000: ...") are diagnostics for
// logs; the transcript shows a sentence that names the problem and the remedy
// instead of the wire jargon. Bare engine strings keep their existing
// kind-based wording, so only envelope-wrapped host failures are remapped.

import { knownModelSourceErrorText } from '../app/model-source-errors'

export interface HostEnvelope {
  channel?: string
  inner: string
  enveloped: boolean
}

const CHANNEL_PREFIX = /^channel '([^']+)' failed: /
const RPC_PREFIX = /^app-server rpc error -?\d+: /

/** Strip the host/router envelopes and keep the channel plus the inner reason. */
export function parseHostEnvelope(raw: string): HostEnvelope {
  let rest = raw.trim()
  let channel: string | undefined
  const channelMatch = CHANNEL_PREFIX.exec(rest)
  if (channelMatch) {
    channel = channelMatch[1]
    rest = rest.slice(channelMatch[0].length)
  }
  const rpcMatch = RPC_PREFIX.exec(rest)
  const enveloped = channelMatch !== null || rpcMatch !== null
  if (rpcMatch) rest = rest.slice(rpcMatch[0].length)
  return { channel, inner: rest.trim(), enveloped }
}

const AUTH_FAILURE =
  /OAuth token refresh failed|OAuth refresh failed|refresh_token_invalidated|login_expired|Your session has ended|credential (?:is )?(?:missing|invalid|no longer stored)|requires (?:re-?)?login|not (?:logged in|authenticated)/i
const NETWORK_FAILURE =
  /timed? ?out|\btimeout\b|connection (?:refused|reset|closed|failed)|network (?:is )?unreachable|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|dns (?:lookup )?(?:failed|error)/i
const STARTUP_CHANNEL = /^session:(?:new|start)$|^session\/prepare$/
const INTERNAL_STAGE_PREFIX = /^administrator approval requirements failed:\s*/i

/** Strip internal engine startup stage labels that are meaningless to users. */
export function stripInternalErrorPrefixes(raw: string): string {
  return raw.trim().replace(INTERNAL_STAGE_PREFIX, '').trim()
}

export function isAuthFailureText(text: string): boolean {
  return AUTH_FAILURE.test(text)
}

export function isNetworkFailureText(text: string): boolean {
  return NETWORK_FAILURE.test(text)
}

/**
 * Map an envelope failure to localized, actionable copy. Returns undefined when
 * the text is not an envelope failure or not one of these families, so callers
 * keep their own wording.
 */
export function friendlyErrorText(raw: string, t: (key: string) => string): string | undefined {
  const { channel, inner, enveloped } = parseHostEnvelope(raw)
  if (!enveloped) return undefined
  const detail = stripInternalErrorPrefixes(inner)
  const sourceError = knownModelSourceErrorText(detail, t)
  if (sourceError !== undefined) return sourceError
  if (AUTH_FAILURE.test(detail)) return t('error_auth_expired')
  if (NETWORK_FAILURE.test(detail)) return t('error_network_unreachable')
  if (channel && STARTUP_CHANNEL.test(channel) && detail) {
    return t('error_startup_generic').replace('{detail}', detail)
  }
  return undefined
}
