import { expect, test } from 'bun:test'
import vectors from '../../../../contracts/vectors/storage-settings.json'
import { deviceStorageEn, deviceStorageZh } from '../../i18n/device-storage-messages'
import { REVIEW_DAY_OPTIONS, REVIEW_PAGE_SIZE, STORAGE_DISPLAY_CATEGORIES, formatStorageBytes } from './storage-model'
import { worktreeContains, worktreeConversations, worktreeDeleteErrorKey, worktreeSource } from './worktree-storage-model'

test('storage categories, filters and pagination follow the committed contract', () => {
  expect([...STORAGE_DISPLAY_CATEGORIES]).toEqual(vectors.categories)
  expect([...REVIEW_DAY_OPTIONS]).toEqual(vectors.review.days)
  expect(REVIEW_PAGE_SIZE).toBe(vectors.review.pageSize)
})

for (const entry of vectors.bytes) test(`storage size ${entry.value} uses the declared label`, () => {
  expect(formatStorageBytes(entry.value)).toBe(entry.label)
})
for (const entry of vectors.worktreePaths) test(`worktree ownership boundary: ${entry.path}`, () => {
  expect(worktreeContains(entry.root, entry.path)).toBe(entry.included)
})

test('known worktree conversations include pinned branches while excluding unrelated paths and ephemeral tasks', () => {
  const rows = [
    { id: 'root', workdir: '/worktrees/one/src', projectRoot: '/projects/main' },
    { id: 'child', workdir: '/worktrees/one', parentSessionId: 'root' },
    { id: 'pinned-child', workdir: '/worktrees/one', parentSessionId: 'root', sidebarPinnedAt: 1 },
    { id: 'ephemeral', workdir: '/worktrees/one', ephemeral: true },
    { id: 'unrelated', workdir: '/worktrees/one-more' },
  ]
  const known = worktreeConversations('/worktrees/one', rows)
  expect(known.map(row => row.id)).toEqual(['root', 'pinned-child'])
  expect(worktreeSource(known)?.id).toBe('pinned-child')
})

test('worktree deletion failures map to localized guidance without exposing raw diagnostics or paths', () => {
  expect(worktreeDeleteErrorKey(new Error("channel 'worktree:storage-delete' failed: worktree-pinned"))).toBe('worktrees_delete_pinned')
  expect(worktreeDeleteErrorKey(new Error("channel 'worktree:storage-delete' failed: worktree-in-use"))).toBe('worktrees_delete_in_use')
  expect(worktreeDeleteErrorKey('Active conversations changed during worktree removal')).toBe('worktrees_delete_in_use')
  expect(worktreeDeleteErrorKey(new Error("channel 'worktree:storage-delete' failed: Cannot safely remove this managed worktree. Check the path and manually unmount any volumes in or on it before retrying."))).toBe('worktrees_delete_unmount')
  expect(worktreeDeleteErrorKey(new Error("channel 'worktree:storage-delete' failed: Not a managed linked worktree"))).toBe('worktrees_delete_unverified')
  expect(worktreeDeleteErrorKey(new Error('Cannot snapshot special filesystem entry: X:\\fixture\\private\\pipe'))).toBe('worktrees_delete_unverified')
  expect(worktreeDeleteErrorKey(new Error("EPERM: operation not permitted, fsync 'X:\\fixture\\private\\history.bundle'"))).toBe('worktrees_delete_error')

  for (const key of [
    'worktrees_delete_pinned',
    'worktrees_delete_in_use',
    'worktrees_delete_unmount',
    'worktrees_delete_unverified',
    'worktrees_delete_error',
  ] as const) {
    expect(Boolean(deviceStorageEn[key])).toBe(true)
    expect(Boolean(deviceStorageZh[key])).toBe(true)
    expect(deviceStorageEn[key]?.includes('C:\\')).toBe(false)
    expect(deviceStorageZh[key]?.includes('C:\\')).toBe(false)
  }
})
