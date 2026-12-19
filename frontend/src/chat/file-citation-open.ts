import { t } from '../i18n'
import { normalizeResourcePath } from '../../../contracts/end-resources'

const absolute = /^(?:[/\\]|[a-zA-Z]:[\\/])/

/** An empty source marks an assistant reply with no reliable history. Other
 * markdown surfaces omit the attribute and use their active workspace. */
export function openFileCitation(rawPath: string, line: number | undefined, sessionId: string, source?: string, column?: number): void {
  if (!rawPath) return
  const w = window as any
  const location = Number.isFinite(line) && line! > 0
    ? { line: Math.floor(line!), ...(Number.isFinite(column) && column! > 0 ? { column: Math.floor(column!) } : {}) }
    : undefined
  const open = (path: string) => w.klausOpenWorkspaceFilePath?.(path, location)
  const unavailable = () => w.showToast?.(t('citation_source_unavailable'))
  const fixed = absolute.test(rawPath)
  if (source === undefined && fixed) { open(rawPath); return }
  if (source === '' && !fixed) { unavailable(); return }
  const active = w.currentSessionId
  const workdir = w.klaus?.session?.getResolvedWorkdir?.(sessionId) as Promise<{ workdir?: string | null } | null> | undefined
  if (!workdir) { unavailable(); return }
  void workdir.then(data => {
    if (active !== w.currentSessionId) return
    const current = data?.workdir
    if (!current) { unavailable(); return }
    const cwd = source ?? current
    const ssh = current.startsWith('ssh://')
    if (ssh || cwd.startsWith('ssh://')) {
      if (!ssh || current !== cwd || active && active !== sessionId) { unavailable(); return }
      const root = /^ssh:\/\/[^/]+(\/.*)$/.exec(cwd)?.[1]
      if (!root || rawPath.endsWith('.canvas.tsx')) { unavailable(); return }
      const path = normalizeResourcePath(rawPath, root)
      if (root !== '/' && path !== root && !path.startsWith(root + '/')) { unavailable(); return }
      open(path)
      return
    }
    if (fixed) { open(rawPath); return }
    if (!absolute.test(cwd)) { unavailable(); return }
    open(normalizeResourcePath(rawPath, cwd))
  }).catch(unavailable)
}

export function openFileCitationFromElement(chip: HTMLElement): void {
  const data = chip.dataset
  openFileCitation(data.filePath || '', Number(data.fileLine), data.fileSession || (window as any).currentSessionId || '', data.fileCwd, Number(data.fileColumn))
}
