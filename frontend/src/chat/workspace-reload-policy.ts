export interface WorkspaceChangeItem { kind?: string; path?: string; isDir?: boolean }
export interface WorkspaceChangeNotification { type?: string; sessionId?: string; events?: WorkspaceChangeItem[] }

export function normalizeWorkspacePath(path: unknown) {
  return String(path || '').replace(/\\/g, '/').replace(/\/+$/, '')
}

export function workspacePathTouchesPath(changedPath: unknown, targetPath: unknown) {
  const changed = normalizeWorkspacePath(changedPath)
  const target = normalizeWorkspacePath(targetPath)
  return !!changed && !!target && (changed === target || changed.startsWith(target + '/') || target.startsWith(changed + '/'))
}

export function workspaceEventTouchesAnyPath(event: WorkspaceChangeNotification, targets: readonly string[]) {
  return targets.map(normalizeWorkspacePath).filter(Boolean).some(target => !event.events?.length || event.events.some(item => workspacePathTouchesPath(item.path, target)))
}

export function shouldReloadWorkspaceFileOnChange(event: WorkspaceChangeNotification, targets: readonly string[], isRecentSelfWrite: (path: string) => boolean) {
  const normalizedTargets = targets.map(normalizeWorkspacePath).filter(Boolean)
  if (!normalizedTargets.length) return false
  if (event.type === 'workspace:invalidated') return true
  return event.type === 'workspace:changed' && workspaceEventTouchesAnyPath(event, normalizedTargets)
    && !normalizedTargets.some(isRecentSelfWrite)
}

export function shouldReloadWorkspaceMediaOnChange(event: WorkspaceChangeNotification, targets: readonly string[]) {
  return event.type === 'workspace:changed' && !!event.events?.some(item => {
    const changed = normalizeWorkspacePath(item.path)
    return !!changed && targets.some(path => {
      const target = normalizeWorkspacePath(path)
      return !!target && (changed === target || changed.startsWith(target + '/')
        || (target.startsWith(changed + '/') && (item.kind === 'unlink' || item.kind === 'delete' || item.isDir !== true)))
    })
  })
}

const MISSING_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'NOT_FOUND'])
const TERMINAL_ERROR_CODES = new Set(['ENOENT', 'ENOTDIR', 'NOT_FOUND', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM', 'FORBIDDEN', 'FILE_REFUSED', 'INVALID_PATH'])
const MISSING_ERROR_PATTERN = /(?:^|\b)(?:file not found|no such file|enoent|enotdir|file no longer exists)(?:\b|$)/i
const TERMINAL_ERROR_PATTERN = /(?:^|\b)(?:eisdir|eloop|eacces|eperm|not a file|permission denied|access denied|operation not permitted|path outside (?:preview scope|session workspace)|invalid (?:path|filepath|sessionid)|read refused|file refused|forbidden|revoked|file too large|preview authorization unavailable)(?:\b|$)/i

export function extractWorkspaceLoadErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const record = error as { code?: unknown; data?: { code?: unknown; error?: { code?: unknown } } }
  const raw = record.code ?? record.data?.code ?? record.data?.error?.code
  return typeof raw === 'string' ? raw.trim().toUpperCase() : ''
}

export function extractWorkspaceLoadErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error.trim()
  if (error instanceof Error) return (error.message || '').trim()
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; error?: unknown }
    if (typeof record.message === 'string') return record.message.trim()
    if (typeof record.error === 'string') return record.error.trim()
  }
  return String(error ?? '').trim()
}

export function isWorkspaceFileMissingError(error: unknown): boolean {
  const code = extractWorkspaceLoadErrorCode(error)
  if (code && MISSING_ERROR_CODES.has(code)) return true
  const message = extractWorkspaceLoadErrorMessage(error)
  return Boolean(message && MISSING_ERROR_PATTERN.test(message))
}

export function isWorkspaceTerminalLoadError(error: unknown): boolean {
  if (isWorkspaceFileMissingError(error)) return true
  const code = extractWorkspaceLoadErrorCode(error)
  if (code && TERMINAL_ERROR_CODES.has(code)) return true
  const message = extractWorkspaceLoadErrorMessage(error)
  return Boolean(message && TERMINAL_ERROR_PATTERN.test(message))
}

/**
 * Keep the last loaded view mounted when a refresh fails transiently.
 * Unloaded tabs always show the full error state, and clean tabs still clear
 * on definitive missing-file or permission/scope refusals; dirty tabs always
 * preserve unsaved local edits.
 */
export function shouldPreserveLoadedWorkspaceTabOnRefreshError(
  tab: { loaded: boolean; dirty: boolean },
  error: unknown,
): boolean {
  if (!tab.loaded) return false
  if (tab.dirty) return true
  return !isWorkspaceTerminalLoadError(error)
}
