import { afterEach, describe, expect, test } from 'bun:test'
import {
  evaluateMinVersion,
  isSoftMinVersionDismissed,
  MIN_VERSION_DISMISS_TTL_MS,
  parseClientConfigNotice,
} from './client-config'
import {
  isLaggingAtLeastVersions,
  shouldShowStaleDownloadedReminder,
  STALE_DOWNLOAD_REMINDER_DELAY_MS,
  type UpdateStatus,
} from './model'
import {
  applyClientConfig,
  applyUpdateStatus,
  dismissAnnouncement,
  dismissSoftMinVersion,
  dismissStaleReadyReminder,
  resetUpdateNotices,
  updateSnapshot,
} from './store'

afterEach(() => {
  resetUpdateNotices()
})

describe('client-config notice parsing and min_version evaluation', () => {
  test('stays conservative when offline, unconfigured, or malformed', () => {
    expect(parseClientConfigNotice(null)).toBeNull()
    expect(parseClientConfigNotice({ ok: false, error: 'config_unavailable' })).toBeNull()

    const empty = parseClientConfigNotice({
      ok: true,
      config: { version: 1, minClientVersion: '', announcement: null },
    })
    expect(empty).toEqual({ minClientVersion: null, hardMinClientVersion: null, announcement: null })
    expect(evaluateMinVersion('0.8.14', empty)).toEqual({ kind: 'none' })
    expect(evaluateMinVersion(undefined, empty)).toEqual({ kind: 'none' })
  })

  test('distinguishes soft reminders from hard minimum-version blocks', () => {
    const notice = parseClientConfigNotice({
      ok: true,
      config: {
        version: 1,
        minClientVersion: '0.8.18',
        hardMinClientVersion: '0.8.15',
        announcement: {
          id: 'notice-1',
          text: 'Please upgrade soon',
          level: 'warn',
          url: 'https://klaus-ai.cn/updates',
          actionLabel: 'Details',
        },
      },
    })
    expect(notice?.announcement).toEqual({
      id: 'notice-1',
      text: 'Please upgrade soon',
      level: 'warning',
      url: 'https://klaus-ai.cn/updates',
      actionLabel: 'Details',
    })

    expect(evaluateMinVersion('0.8.14', notice)).toEqual({
      kind: 'hard',
      currentVersion: '0.8.14',
      minVersion: '0.8.15',
    })
    expect(evaluateMinVersion('0.8.15', notice)).toEqual({
      kind: 'soft',
      currentVersion: '0.8.15',
      minVersion: '0.8.18',
    })
    expect(evaluateMinVersion('0.8.18', notice)).toEqual({ kind: 'none' })
  })

  test('strips non-HTTPS announcement URLs and respects soft dismiss TTL', () => {
    const notice = parseClientConfigNotice({
      announcement: { id: 'a1', text: 'Hello', level: 'info', url: 'javascript:alert(1)' },
    })
    expect(notice?.announcement).toEqual({ id: 'a1', text: 'Hello', level: 'info' })

    const now = 1_700_000_000_000
    expect(isSoftMinVersionDismissed({ version: '0.8.18', timestamp: now - 1000 }, '0.8.18', now)).toBe(true)
    expect(isSoftMinVersionDismissed({ version: '0.8.18', timestamp: now - MIN_VERSION_DISMISS_TTL_MS }, '0.8.18', now)).toBe(false)
    expect(isSoftMinVersionDismissed({ version: '0.8.17', timestamp: now - 1000 }, '0.8.18', now)).toBe(false)
  })
})

describe('stale downloaded reminder (>= 2 versions behind and > 48h ready)', () => {
  test('computes version lag accurately across patch, minor, and major releases', () => {
    expect(isLaggingAtLeastVersions('0.8.15', '0.8.15')).toBe(false)
    expect(isLaggingAtLeastVersions('0.8.16', '0.8.15')).toBe(false)
    expect(isLaggingAtLeastVersions('0.8.15', '0.8.16')).toBe(false)
    expect(isLaggingAtLeastVersions('0.8.15', '0.8.17')).toBe(true)
    expect(isLaggingAtLeastVersions('0.8.14', '0.8.18')).toBe(true)
    expect(isLaggingAtLeastVersions('0.8.15', '0.9.0')).toBe(false)
    expect(isLaggingAtLeastVersions('0.8.15', '0.9.1')).toBe(true)
    expect(isLaggingAtLeastVersions('0.8.15', '1.0.0')).toBe(true)
  })

  test('triggers once per version only after 48h and deduplicates after dismissal', () => {
    const now = 1_700_500_000_000
    const base: UpdateStatus = {
      supported: true,
      state: 'downloaded',
      currentVersion: '0.8.14',
      availableVersion: '0.8.18',
      downloadedAt: now - STALE_DOWNLOAD_REMINDER_DELAY_MS - 1_000,
    }

    expect(shouldShowStaleDownloadedReminder({ status: base, now, acknowledgedVersion: null })).toBe(true)
    expect(shouldShowStaleDownloadedReminder({ status: base, now, acknowledgedVersion: '0.8.18' })).toBe(false)
    expect(shouldShowStaleDownloadedReminder({
      status: { ...base, downloadedAt: now - STALE_DOWNLOAD_REMINDER_DELAY_MS + 60_000 },
      now,
      acknowledgedVersion: null,
    })).toBe(false)
    expect(shouldShowStaleDownloadedReminder({
      status: { ...base, currentVersion: '0.8.17', availableVersion: '0.8.18' },
      now,
      acknowledgedVersion: null,
    })).toBe(false)
    expect(shouldShowStaleDownloadedReminder({
      status: base,
      now,
      acknowledgedVersion: null,
      hardBlockActive: true,
    })).toBe(false)
  })
})

describe('update store integration for min_version, announcement, and stale reminder', () => {
  test('surfaces announcement, soft/hard min_version, and deduplicated stale reminder', () => {
    const oldDownloadedAt = Date.now() - STALE_DOWNLOAD_REMINDER_DELAY_MS - 5_000
    applyUpdateStatus({
      supported: true,
      state: 'downloaded',
      currentVersion: '0.8.14',
      availableVersion: '0.8.18',
      downloadedAt: oldDownloadedAt,
      installOnQuit: true,
    })

    expect(updateSnapshot().staleReadyReminder).toBe(true)
    dismissStaleReadyReminder()
    expect(updateSnapshot().staleReadyReminder).toBe(false)

    // A newer downloaded version reminds once again when also stale.
    applyUpdateStatus({
      supported: true,
      state: 'downloaded',
      currentVersion: '0.8.14',
      availableVersion: '0.8.19',
      downloadedAt: oldDownloadedAt,
      installOnQuit: true,
    })
    expect(updateSnapshot().staleReadyReminder).toBe(true)
    dismissStaleReadyReminder()
    expect(updateSnapshot().staleReadyReminder).toBe(false)

    // Soft min_version + announcement
    applyClientConfig({
      ok: true,
      config: {
        minClientVersion: '0.8.18',
        announcement: { id: 'a-1', text: 'Update notice', level: 'info' },
      },
    })
    expect(updateSnapshot().minVersionSoftVisible).toBe(true)
    expect(updateSnapshot().minVersionHardVisible).toBe(false)
    expect(updateSnapshot().announcement?.id).toBe('a-1')

    dismissAnnouncement()
    expect(updateSnapshot().announcement).toBeNull()
    dismissSoftMinVersion()
    expect(updateSnapshot().minVersionSoftVisible).toBe(false)

    // New announcement id reappears; hard min_version cannot be dismissed.
    applyClientConfig({
      ok: true,
      config: {
        minClientVersion: '0.8.18',
        hardMinClientVersion: '0.8.15',
        announcement: { id: 'a-2', text: 'Critical notice', level: 'danger' },
      },
    })
    expect(updateSnapshot().announcement?.id).toBe('a-2')
    expect(updateSnapshot().minVersionHardVisible).toBe(true)
    expect(updateSnapshot().minVersionSoftVisible).toBe(false)
  })
})
