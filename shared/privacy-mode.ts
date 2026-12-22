/** Persisted preference key controlling presentation-only identity masking for screen recording and demos. Absent means off. */
export const PRIVACY_MODE_KEY = 'appearance.privacy_mode';

/** Local storage mirror used to avoid flashing real identity details before the async KV read resolves. */
export const PRIVACY_MODE_LOCAL_STORAGE_KEY = 'klaus_privacy_mode_mirror';

/** Interpret a raw preference value for privacy mode; defaults to false when unset or unrecognized. */
export function isPrivacyModeEnabled(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'on' || normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'enabled';
}

/** Serialize a boolean privacy mode state into the canonical settings KV value. */
export function serializePrivacyMode(enabled: boolean): 'on' | 'off' {
  return enabled ? 'on' : 'off';
}

const EMAIL_IN_TEXT_RE = /([^\s@<>()"',;:?&=\\/]+@[^\s@<>()"',;:?&=\\/]+\.[^\s@<>()"',;:?&=\\/]+)/;
const PHONE_CANDIDATE_RE = /^\+?[\d][\d\s().-]{5,}\d$/;
const OPAQUE_ID_RE = /^(?:(?:usr|user|acct|acc|id|org|uid)[_-][A-Za-z0-9_-]{3,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_-]{16,})$/i;

function firstGrapheme(value: string): string {
  const chars = Array.from(value);
  return chars[0] ?? '';
}

/** Mask an email address while preserving recognizable structure (e.g. `alice@example.com` -> `a***@e***.com`). */
export function maskEmail(raw: string): string {
  const trimmed = raw.trim();
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex >= trimmed.length - 1) return trimmed ? maskAccountId(trimmed) : '';
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const maskedLocal = `${firstGrapheme(local)}***`;
  const dotIndex = domain.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex >= domain.length - 1) {
    return `${maskedLocal}@${firstGrapheme(domain)}***`;
  }
  const host = domain.slice(0, dotIndex);
  const tld = domain.slice(dotIndex);
  return `${maskedLocal}@${firstGrapheme(host)}***${tld}`;
}

/** Mask a phone number while keeping country code and boundary digits readable (e.g. `+86 13812345678` -> `+86 138****5678`). */
export function maskPhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ccMatch = trimmed.match(/^(\+\d{1,3}[\s-]+)(.+)$/);
  const prefix = ccMatch ? ccMatch[1]! : '';
  const body = ccMatch ? ccMatch[2]! : trimmed;
  const digits = body.replace(/\D/g, '');
  if (digits.length < 6) return `${prefix}****`;
  if (digits.length <= 8) {
    return `${prefix}${digits.slice(0, 2)}****${digits.slice(-2)}`;
  }
  return `${prefix}${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

/** Mask an opaque account ID or short handle-like identifier. */
export function maskAccountId(raw: string): string {
  const chars = Array.from(raw.trim());
  if (chars.length === 0) return '';
  if (chars.length <= 2) return '••••';
  if (chars.length <= 6) return `${chars[0]}••••`;
  return `${chars.slice(0, 2).join('')}••••${chars.slice(-2).join('')}`;
}

/** Mask a profile handle (without leading `@`) to a neutral demo handle. */
export function maskHandle(raw: string | null | undefined): string {
  const cleaned = typeof raw === 'string' ? raw.replace(/^@/, '').trim() : '';
  return cleaned ? 'demo' : '';
}

/**
 * Mask a provider or account display identifier for presentation-only privacy mode.
 * Emails, phone numbers, handles, opaque IDs, and personal display names are all
 * normalized into clean masked or neutral demo labels without mutating stored data.
 */
export function maskAccountIdentifier(
  raw: string | null | undefined,
  fallbackLabel: string,
  index?: number,
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const indexedFallback = typeof index === 'number' && index >= 0
    ? `${fallbackLabel} ${index + 1}`
    : fallbackLabel;
  if (!trimmed) return indexedFallback;

  const emailMatch = trimmed.match(EMAIL_IN_TEXT_RE);
  if (emailMatch?.[1]) {
    return maskEmail(emailMatch[1]);
  }

  if (PHONE_CANDIDATE_RE.test(trimmed) && trimmed.replace(/\D/g, '').length >= 7) {
    return maskPhone(trimmed);
  }

  if (trimmed.startsWith('@') && trimmed.length > 1) {
    return '@demo';
  }

  if (OPAQUE_ID_RE.test(trimmed)) {
    return maskAccountId(trimmed);
  }

  return indexedFallback;
}

/** Mask any embedded email address inside a displayed invite link while preserving scheme and path. */
export function maskInviteLink(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const decodedEmail = trimmed.replace(EMAIL_IN_TEXT_RE, match => maskEmail(match));
  if (decodedEmail !== trimmed) return decodedEmail;
  return trimmed.replace(/([?&]email=)([^&#]+)/i, (_full, key: string, encoded: string) => {
    try {
      const value = decodeURIComponent(encoded);
      return `${key}${maskEmail(value)}`;
    } catch {
      return `${key}***`;
    }
  });
}
