// Pure control-plane notice model for `/api/client/config`: parses
// `minClientVersion` (soft vs hard) and `announcement` conservatively so
// unconfigured or offline clients are never locked out or disrupted.
import { compareSemver, parseSemver, type DismissRecord } from './model'

export type AnnouncementLevel = 'info' | 'warning' | 'danger'

export interface ClientAnnouncement {
  id: string
  text: string
  level: AnnouncementLevel
  url?: string
  actionLabel?: string
}

export interface ParsedClientConfigNotice {
  minClientVersion: string | null
  hardMinClientVersion: string | null
  announcement: ClientAnnouncement | null
}

export type MinVersionStatus =
  | { kind: 'none' }
  | { kind: 'soft'; currentVersion: string; minVersion: string }
  | { kind: 'hard'; currentVersion: string; minVersion: string }

export const ANNOUNCEMENT_DISMISSED_KEY = 'klaus_client_announcement_dismissed_id'
export const MIN_VERSION_SOFT_DISMISSED_KEY = 'klaus_min_version_soft_dismissed'
/** Soft minimum-version reminders stay quiet for 24h after dismissal. */
export const MIN_VERSION_DISMISS_TTL_MS = 24 * 60 * 60 * 1000

function cleanSemver(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return parseSemver(trimmed) ? trimmed : null
}

function normalizeLevel(raw: unknown): AnnouncementLevel {
  if (typeof raw !== 'string') return 'info'
  const lower = raw.trim().toLowerCase()
  if (lower === 'warning' || lower === 'warn') return 'warning'
  if (lower === 'danger' || lower === 'error' || lower === 'critical') return 'danger'
  return 'info'
}

function safeHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch {
    return undefined
  }
}

function parseAnnouncement(raw: unknown): ClientAnnouncement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  const text = typeof record.text === 'string' ? record.text.trim() : ''
  if (!id || !text) return null
  const url = safeHttpsUrl(record.url)
  const actionLabel = typeof record.actionLabel === 'string' && record.actionLabel.trim()
    ? record.actionLabel.trim()
    : undefined
  return {
    id,
    text,
    level: normalizeLevel(record.level),
    ...(url ? { url } : {}),
    ...(actionLabel ? { actionLabel } : {}),
  }
}

/**
 * Accepts either the host IPC envelope (`{ ok: true, config: {...} }`) or a raw
 * `/api/client/config` payload. Returns null when the response is unavailable
 * so offline launches never trigger minimum-version gates.
 */
export function parseClientConfigNotice(raw: unknown): ParsedClientConfigNotice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const envelope = raw as Record<string, unknown>
  if (Object.hasOwn(envelope, 'ok') && envelope.ok !== true) return null
  const source = Object.hasOwn(envelope, 'config')
    ? (envelope.config && typeof envelope.config === 'object' && !Array.isArray(envelope.config)
        ? envelope.config as Record<string, unknown>
        : null)
    : envelope
  if (!source) return null

  const minClientVersion = cleanSemver(source.minClientVersion)
  const hardMinClientVersion = cleanSemver(source.hardMinClientVersion)
  const announcement = parseAnnouncement(source.announcement)
  return { minClientVersion, hardMinClientVersion, announcement }
}

/**
 * Conservative minimum-version evaluation: returns `none` whenever either the
 * server policy or the current version is missing/invalid.
 */
export function evaluateMinVersion(
  currentVersion: string | null | undefined,
  config: ParsedClientConfigNotice | null,
): MinVersionStatus {
  if (!config || !currentVersion || !parseSemver(currentVersion)) return { kind: 'none' }
  if (config.hardMinClientVersion) {
    const cmp = compareSemver(currentVersion, config.hardMinClientVersion)
    if (cmp !== null && cmp < 0) {
      return { kind: 'hard', currentVersion: currentVersion.trim(), minVersion: config.hardMinClientVersion }
    }
  }
  if (config.minClientVersion) {
    const cmp = compareSemver(currentVersion, config.minClientVersion)
    if (cmp !== null && cmp < 0) {
      return { kind: 'soft', currentVersion: currentVersion.trim(), minVersion: config.minClientVersion }
    }
  }
  return { kind: 'none' }
}

export function isSoftMinVersionDismissed(
  record: DismissRecord | null,
  minVersion: string | null | undefined,
  now: number,
): boolean {
  if (!record || !minVersion || record.version !== minVersion) return false
  const age = now - record.timestamp
  return age >= 0 && age < MIN_VERSION_DISMISS_TTL_MS
}
