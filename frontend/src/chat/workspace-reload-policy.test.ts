import { expect, test } from 'bun:test'
import {
  isWorkspaceFileMissingError,
  isWorkspaceTerminalLoadError,
  shouldPreserveLoadedWorkspaceTabOnRefreshError,
  shouldReloadWorkspaceFileOnChange,
  shouldReloadWorkspaceMediaOnChange,
  type WorkspaceChangeItem,
  type WorkspaceChangeNotification,
} from './workspace-reload-policy'

const changed = (...events: WorkspaceChangeItem[]) => ({ type: 'workspace:changed', events })
const video = '/repo/media/clip.mp4'
const decisions = (event: WorkspaceChangeNotification, targets: string[], ownWrite = (_path: string) => false) => [
  shouldReloadWorkspaceFileOnChange(event, targets, ownWrite),
  shouldReloadWorkspaceMediaOnChange(event, targets),
]

test('ignores repository edits for an external video', () => {
  expect(decisions(changed({ path: '/repo/notes.txt' }), ['/external/clip.mp4'])).toEqual([false, false])
})

test('ignores sibling edits for a repository video', () => {
  expect(decisions(changed({ path: '/repo/media/notes.txt' }), [video])).toEqual([false, false])
})

test('preserves media for live ancestor directory events but reloads on removal', () => {
  for (const kind of ['change', 'add']) {
    expect(decisions(changed({ path: '/repo/media', isDir: true, kind }), [video])).toEqual([true, false])
  }
  for (const kind of ['unlink', 'delete']) {
    expect(decisions(changed({ path: '/repo/media', isDir: true, kind }), [video])).toEqual([true, true])
  }
})

test('reloads for direct changes to the tab path or resolved preview path', () => {
  const previewPath = '/external/resolved.mp4'
  for (const path of [video, previewPath]) {
    expect(decisions(changed({ path, kind: 'change' }), [video, previewPath])).toEqual([true, true])
  }
})

test('suppresses file reload for a recent self-write on either normalized target', () => {
  const previewPath = '/external/resolved.mp4'
  expect(decisions(changed({ path: video }), [video, '\\external\\resolved.mp4'], path => path === previewPath)).toEqual([false, true])
})

test('refreshes file authorization without forcing a media reload on invalidation', () => {
  const event = { type: 'workspace:invalidated' }
  expect(decisions(event, [video], () => true)).toEqual([true, false])
  expect(decisions(event, [])).toEqual([false, false])
})

test('refreshes file data without forcing media reload for pathless notifications', () => {
  expect(decisions(changed(), [video])).toEqual([true, false])
})

test('classifies missing-file and terminal access errors separately from transient failures', () => {
  const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
  const nestedForbidden = Object.assign(new Error('Access denied'), { data: { error: { code: 'EACCES' } } })
  const remoteOffline = Object.assign(new Error('The remote computer is offline or reconnecting.'), {
    data: { code: 'remote_host_offline' },
  })
  const remoteTimeout = Object.assign(new Error('The remote request timed out before confirmation.'), {
    data: { code: 'remote_request_timeout' },
  })

  expect(isWorkspaceFileMissingError('file not found')).toBe(true)
  expect(isWorkspaceFileMissingError(enoent)).toBe(true)
  expect(isWorkspaceFileMissingError('ENOENT: no such file or directory, open "/tmp/a.ts"')).toBe(true)
  expect(isWorkspaceFileMissingError(remoteOffline)).toBe(false)

  expect(isWorkspaceTerminalLoadError(enoent)).toBe(true)
  expect(isWorkspaceTerminalLoadError(nestedForbidden)).toBe(true)
  expect(isWorkspaceTerminalLoadError('path outside session workspace')).toBe(true)
  expect(isWorkspaceTerminalLoadError('EPERM: operation not permitted')).toBe(true)
  expect(isWorkspaceTerminalLoadError('not a file')).toBe(true)

  expect(isWorkspaceTerminalLoadError(remoteOffline)).toBe(false)
  expect(isWorkspaceTerminalLoadError(remoteTimeout)).toBe(false)
  expect(isWorkspaceTerminalLoadError(new Error('socket hang up'))).toBe(false)
  expect(isWorkspaceTerminalLoadError('The remote desktop connection was closed.')).toBe(false)
})

test('preserves loaded clean tabs only on transient errors, while keeping dirty tabs intact and never preserving unloaded tabs', () => {
  const remoteOffline = new Error('The remote computer is offline or reconnecting.')
  const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
  const denied = new Error('EACCES: permission denied')

  // Unloaded tab (first load) never preserves an empty view.
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: false, dirty: false }, remoteOffline)).toBe(false)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: false, dirty: false }, enoent)).toBe(false)

  // Loaded clean tab preserves view on transient errors, clears on missing/refused errors.
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: false }, remoteOffline)).toBe(true)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: false }, 'ETIMEDOUT')).toBe(true)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: false }, enoent)).toBe(false)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: false }, 'file not found')).toBe(false)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: false }, denied)).toBe(false)

  // Loaded dirty tab always preserves unsaved edits.
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: true }, remoteOffline)).toBe(true)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: true }, enoent)).toBe(true)
  expect(shouldPreserveLoadedWorkspaceTabOnRefreshError({ loaded: true, dirty: true }, denied)).toBe(true)
})
