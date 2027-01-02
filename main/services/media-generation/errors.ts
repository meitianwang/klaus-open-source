export type MediaFailure = { stage: 'request' | 'response' | 'generation'; code: string; httpStatus?: number };

// Never forward arbitrary Error.code values: adapters can populate them from response bodies.
const networkCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL', 'EPIPE', 'EACCES', 'EPERM',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_PRX_TLS', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR', 'EPROTO',
]);
const httpCodes = new Set([
  'invalid_request_error', 'invalid_value', 'unsupported_content_type', 'unsupported_media_type',
  'invalid_image', 'invalid_image_format', 'invalid_image_size', 'model_not_found', 'rate_limit_exceeded',
  'insufficient_quota', 'invalid_api_key', 'content_policy_violation',
]);
export function recognizedHttpCode(value: unknown): value is string {
  return typeof value === 'string' && httpCodes.has(value);
}
export function isDiagnosticCode(code: string): boolean {
  return networkCodes.has(code) || httpCodes.has(code) ||
    ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'GENERATION_TIMEOUT', 'HTTP_ERROR'].includes(code);
}

/** Fetch wraps system errors in cause, sometimes with one child per attempted address. */
export function networkCode(error: unknown): string {
  const pending = [error];
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    if (!item || typeof item !== 'object') continue;
    const { code, cause, errors } = item as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === 'string' && networkCodes.has(code)) return code;
    if (cause && pending.length < 16) pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors.slice(0, 16 - pending.length));
  }
  return 'NETWORK_ERROR';
}

/** Only host-authored failures may cross the media tool boundary. */
export class MediaGenerationError extends Error {
  constructor(message: string, readonly diagnostic?: MediaFailure) { super(message); }
}

export class MediaGenerationTimeout extends MediaGenerationError {
  constructor(message = 'Media generation timed out. An accepted remote job may still finish.') {
    super(message, { stage: 'generation', code: 'GENERATION_TIMEOUT' });
  }
}

export function mediaGenerationErrorText(error: unknown): string {
  return error instanceof MediaGenerationError
    ? error.message
    : 'Media generation failed. Check the generation settings and try again.';
}
