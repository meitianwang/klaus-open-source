// Shared wire contract for masked sensitive input in the built-in browser.
//
// Plaintext entered by the user travels strictly from the desktop dialog over
// an owning-window IPC channel into host memory and directly into the target
// browser page element. Neither the model-facing tool result nor any host log
// or session transcript receives the plaintext value.

export type BrowserSecretFillKind = 'password' | 'otp' | 'pin' | 'api_key' | 'secret';

export type BrowserSecretFillCancelReason =
  | 'cancelled'
  | 'timed_out'
  | 'origin_changed'
  | 'aborted'
  | 'closed'
  | 'completed';

export type BrowserSecretFillStatus =
  | 'filled'
  | 'cancelled'
  | 'origin_changed'
  | 'timed_out'
  | 'failed';

export type BrowserSecretFillAnswerStatus =
  | 'filled'
  | 'cancelled'
  | 'origin_changed'
  | 'expired'
  | 'invalid_target'
  | 'failed';

/** Non-sensitive prompt metadata pushed from the host to the owning main window. */
export interface BrowserSecretFillRequest {
  requestId: string;
  sessionId: string;
  origin: string;
  hostname: string;
  pageUrl: string;
  pageTitle: string;
  fieldLabel: string;
  fieldHint?: string;
  kind: BrowserSecretFillKind;
  submit?: boolean;
  clear?: boolean;
  expiresAtMs: number;
}

/** Push notification sent when a parked secret-fill request is no longer active. */
export interface BrowserSecretFillCancelled {
  requestId: string;
  reason: BrowserSecretFillCancelReason;
}

/** Renderer answer sent over IPC. `value` is present only when action is 'submit'. */
export interface BrowserSecretFillAnswer {
  requestId: string;
  sessionId?: string;
  action: 'submit' | 'cancel';
  value?: string;
}

/** Sanitized acknowledgement returned to the renderer after handling an answer. */
export interface BrowserSecretFillAnswerAck {
  ok: boolean;
  settled: boolean;
  status: BrowserSecretFillAnswerStatus;
  code?: string;
  error?: string;
}

/** Sanitized tool result returned to the model. Never contains plaintext input. */
export interface BrowserSecretFillResult {
  filled: boolean;
  status: BrowserSecretFillStatus;
  origin: string;
  fieldLabel: string;
  kind: BrowserSecretFillKind;
  submitted?: boolean;
  note: string;
}

const VALID_KINDS = new Set<BrowserSecretFillKind>(['password', 'otp', 'pin', 'api_key', 'secret']);

export function normalizeSecretFillKind(value: unknown): BrowserSecretFillKind {
  if (typeof value !== 'string') return 'secret';
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/gu, '_');
  if (normalized === '2fa' || normalized === 'totp' || normalized === 'mfa' || normalized === 'verification_code' || normalized === 'code') {
    return 'otp';
  }
  if (normalized === 'apikey' || normalized === 'token' || normalized === 'access_token' || normalized === 'api_token') {
    return 'api_key';
  }
  if (normalized === 'passcode') return 'pin';
  return VALID_KINDS.has(normalized as BrowserSecretFillKind)
    ? (normalized as BrowserSecretFillKind)
    : 'secret';
}

/**
 * Parse a concrete HTTP(S) origin and hostname for anti-phishing verification.
 * Returns null for opaque, local file, data, script, or malformed URLs.
 */
export function parseSecretFillOrigin(rawUrl: unknown): { origin: string; hostname: string } | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.origin || parsed.origin === 'null' || !parsed.hostname) return null;
    return { origin: parsed.origin, hostname: parsed.hostname };
  } catch {
    return null;
  }
}

/**
 * Produce a clean display URL (origin + pathname, without query parameters or
 * fragments that could obscure the host or contain unrelated tokens).
 */
export function sanitizeSecretFillDisplayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl.slice(0, 200);
    const base = `${parsed.origin}${parsed.pathname || '/'}`;
    return base.length > 200 ? `${base.slice(0, 197)}...` : base;
  } catch {
    return rawUrl.slice(0, 200);
  }
}
