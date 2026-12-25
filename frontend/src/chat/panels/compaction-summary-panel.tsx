import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Icon } from '../../components/Icon'
import { ensureTranscriptReadingMessages, translateTranscriptReading } from '../../i18n/transcript-reading-messages'
import { renderMarkdownHtml } from '../markdown'
import { getSessionStream } from '../stream-store'
import styles from './compaction-summary-panel.module.css'

export interface CompactionSummaryDocument {
  key: string
  sessionId: string
  summaryId?: string
  trigger?: string
  summaryText?: string | null
  isLive?: boolean
  ordinal?: number
}

interface CompactionSummarySnapshot {
  activeKey: string | null
  document: CompactionSummaryDocument | null
  loading: boolean
  langVersion: number
}

const documentsByKey = new Map<string, CompactionSummaryDocument>()
const loadingKeys = new Set<string>()
const listeners = new Set<() => void>()
let activeKey: string | null = null
let langVersion = 0
let cachedSnapshot: CompactionSummarySnapshot | null = null
let openPanelCallback: (() => void) | null = null
let mountedRoot: Root | null = null
let mountedSection: HTMLElement | null = null
let langListenerBound = false

function notify(): void {
  cachedSnapshot = null
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): CompactionSummarySnapshot {
  if (!cachedSnapshot) {
    const doc = activeKey ? documentsByKey.get(activeKey) ?? null : null
    cachedSnapshot = {
      activeKey,
      document: doc,
      loading: Boolean(activeKey && loadingKeys.has(activeKey)),
      langVersion,
    }
  }
  return cachedSnapshot
}

function normalizeSummaryText(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim() : ''
}

export function resolveCompactionSummaryFromHistory(
  sessionId: string,
  summaryId?: string,
): string | null {
  if (!sessionId) return null
  const stream = getSessionStream(sessionId)
  const history = Array.isArray(stream?.history) ? stream.history : []
  if (history.length === 0) return null

  const normalizedId = typeof summaryId === 'string' ? summaryId.trim() : ''
  if (normalizedId) {
    for (let i = history.length - 1; i >= 0; i--) {
      const row = history[i]
      if (!row || typeof row !== 'object') continue
      const rowId = typeof row.uuid === 'string' && row.uuid ? row.uuid : typeof row.id === 'string' ? row.id : ''
      if (rowId !== normalizedId) continue
      if (row.kind === 'compaction' && typeof row.compactionSummary === 'string' && row.compactionSummary.trim()) {
        return row.compactionSummary.trim()
      }
      if (row.kind === 'compact-summary' && typeof row.text === 'string' && row.text.trim()) {
        return row.text.trim()
      }
    }
  }

  // Live auto-compaction units use synthetic keys (`compaction-N`) until history
  // reconciles; look up the latest persisted compaction summary for the session.
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i]
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'compaction' && typeof row.compactionSummary === 'string' && row.compactionSummary.trim()) {
      return row.compactionSummary.trim()
    }
    if (row.kind === 'compact-summary' && typeof row.text === 'string' && row.text.trim()) {
      return row.text.trim()
    }
  }
  return null
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy execCommand fallback below.
  }
  if (typeof document === 'undefined' || !document.body) return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', 'true')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  try {
    textarea.select()
    return typeof document.execCommand === 'function' ? document.execCommand('copy') : false
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}

function countLines(text: string): number {
  if (!text) return 0
  return text.split(/\r?\n/).length
}

export interface CompactionSummaryViewProps {
  doc: CompactionSummaryDocument | null
  loading?: boolean
  onCopyText?: (text: string) => Promise<boolean> | boolean
  onOpenExternal?: (url: string) => void
}

export function CompactionSummaryView({
  doc,
  loading = false,
  onCopyText,
  onOpenExternal,
}: CompactionSummaryViewProps) {
  ensureTranscriptReadingMessages()
  const [copied, setCopied] = useState(false)
  const bodyRef = useRef<HTMLElement | null>(null)
  const summaryText = normalizeSummaryText(doc?.summaryText)
  const hasSummary = summaryText.length > 0
  const trigger = doc?.trigger === 'manual' ? 'manual' : 'auto'
  const lineCount = useMemo(() => countLines(summaryText), [summaryText])

  useEffect(() => {
    setCopied(false)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [doc?.key, summaryText])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  const renderedHtml = useMemo(() => {
    if (!hasSummary) return ''
    return renderMarkdownHtml(summaryText, doc?.sessionId || '')
  }, [hasSummary, summaryText, doc?.sessionId])

  const handleCopy = useCallback(async () => {
    if (!hasSummary) return
    const ok = onCopyText ? await onCopyText(summaryText) : await copyTextToClipboard(summaryText)
    if (ok) setCopied(true)
  }, [hasSummary, onCopyText, summaryText])

  const handleContentClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!anchor) return
    const href = anchor.getAttribute('href') || ''
    if (!href) return
    if (/^https?:\/\//i.test(href)) {
      event.preventDefault()
      if (onOpenExternal) onOpenExternal(href)
      else (window as any)?.klaus?.app?.openExternal?.(href)
    }
  }, [onOpenExternal])

  const titleText = translateTranscriptReading('compaction_summary_panel_title')
  const readOnlyLabel = translateTranscriptReading('compaction_summary_read_only')
  const triggerLabel = translateTranscriptReading(
    trigger === 'manual' ? 'compaction_summary_trigger_manual' : 'compaction_summary_trigger_auto',
  )
  const copyLabel = translateTranscriptReading(copied ? 'compaction_summary_copied' : 'compaction_summary_copy')
  const linesMeta = translateTranscriptReading('compaction_summary_lines_meta').replace('{lines}', String(lineCount))

  return (
    <div
      className={styles.root}
      data-compaction-summary-view="true"
      data-compaction-summary-readonly="true"
      data-compaction-summary-state={loading ? 'loading' : hasSummary ? 'ready' : 'unavailable'}
    >
      <header className={styles.header}>
        <div className={styles.headerMeta}>
          <div className={styles.titleRow}>
            <span className={styles.titleIcon} aria-hidden="true">
              <Icon name="compact-summary" size={15} />
            </span>
            <h2 className={styles.title}>{titleText}</h2>
          </div>
          <div className={styles.badges}>
            <span className={`${styles.badge} ${styles.badgeReadOnly}`} data-readonly-badge="true">
              {readOnlyLabel}
            </span>
            <span className={styles.badge} data-trigger-badge={trigger}>
              {triggerLabel}
            </span>
            {hasSummary && (
              <span className={styles.metaCount}>{linesMeta}</span>
            )}
          </div>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.copyBtn}${copied ? ` ${styles.copyBtnCopied}` : ''}`}
            disabled={!hasSummary || loading}
            aria-label={copyLabel}
            onClick={() => { void handleCopy() }}
            data-compaction-copy="true"
          >
            <Icon name={copied ? 'check' : 'copy'} size={13} />
            <span>{copyLabel}</span>
          </button>
        </div>
      </header>

      <article
        ref={bodyRef}
        className={styles.body}
        data-compaction-summary-body="true"
        tabIndex={0}
      >
        {loading ? (
          <div className={styles.stateCard} role="status" data-compaction-loading="true">
            <span className={styles.loadingStatus}>
              {translateTranscriptReading('compaction_summary_loading')}
            </span>
          </div>
        ) : hasSummary ? (
          <div
            className={`md ${styles.markdown}`}
            data-compaction-markdown="true"
            onClick={handleContentClick}
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <div className={styles.stateCard} data-compaction-empty="true">
            <span className={styles.stateIcon} aria-hidden="true">
              <Icon name="compact-summary" size={15} />
            </span>
            <h3 className={styles.stateTitle}>
              {translateTranscriptReading('compaction_summary_empty_title')}
            </h3>
            <p className={styles.stateDesc}>
              {translateTranscriptReading('compaction_summary_empty_body')}
            </p>
          </div>
        )}
      </article>
    </div>
  )
}

function CompactionSummaryPanelHost() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return (
    <CompactionSummaryView
      doc={snapshot.document}
      loading={snapshot.loading}
    />
  )
}

function ensureHostMounted(): void {
  if (typeof document === 'undefined') return
  if (mountedRoot && mountedSection?.isConnected) return
  const hostBody = document.querySelector<HTMLElement>('#artifacts-panel .artifacts-body')
  if (!hostBody) return
  let section = document.getElementById('compaction-summary-panel')
  if (!section) {
    section = document.createElement('section')
    section.id = 'compaction-summary-panel'
    section.className = 'compaction-summary-panel'
    hostBody.appendChild(section)
  }
  mountedSection = section
  mountedRoot?.unmount()
  mountedRoot = createRoot(section)
  mountedRoot.render(<CompactionSummaryPanelHost />)
}

async function hydrateLiveSummaryIfNeeded(key: string): Promise<void> {
  const doc = documentsByKey.get(key)
  if (!doc || normalizeSummaryText(doc.summaryText)) return

  const fromCurrentHistory = resolveCompactionSummaryFromHistory(doc.sessionId, doc.summaryId)
  if (fromCurrentHistory) {
    documentsByKey.set(key, { ...doc, summaryText: fromCurrentHistory })
    notify()
    return
  }

  if (!doc.isLive) return
  const loadHistory = (window as any)?.loadSessionHistory
  if (typeof loadHistory !== 'function') return

  loadingKeys.add(key)
  notify()
  try {
    await loadHistory(doc.sessionId)
    const latest = documentsByKey.get(key)
    if (!latest) return
    const refreshed = resolveCompactionSummaryFromHistory(latest.sessionId, latest.summaryId)
    if (refreshed) {
      documentsByKey.set(key, { ...latest, summaryText: refreshed })
    }
  } catch {
    // Degrade cleanly to the empty-summary notice; never leave loading stuck.
  } finally {
    loadingKeys.delete(key)
    notify()
  }
}

export function registerCompactionSummary(doc: CompactionSummaryDocument): CompactionSummaryDocument {
  const existing = documentsByKey.get(doc.key)
  const resolvedText = normalizeSummaryText(doc.summaryText)
    || normalizeSummaryText(existing?.summaryText)
    || resolveCompactionSummaryFromHistory(doc.sessionId, doc.summaryId)
    || null
  const merged: CompactionSummaryDocument = {
    ...existing,
    ...doc,
    summaryText: resolvedText,
  }
  documentsByKey.set(doc.key, merged)
  notify()
  return merged
}

export function activateCompactionSummaryPanel(request: { sessionId?: string; key: string }): void {
  ensureHostMounted()
  activeKey = request.key
  notify()
  openPanelCallback?.()
  void hydrateLiveSummaryIfNeeded(request.key)
}

export function closeCompactionSummaryPanel(key: string): void {
  documentsByKey.delete(key)
  loadingKeys.delete(key)
  if (activeKey === key) activeKey = null
  notify()
}

export function clearCompactionSummaries(sessionId?: string): void {
  if (!sessionId) {
    documentsByKey.clear()
    loadingKeys.clear()
    activeKey = null
    notify()
    return
  }
  for (const [key, doc] of documentsByKey) {
    if (doc.sessionId === sessionId) {
      documentsByKey.delete(key)
      loadingKeys.delete(key)
      if (activeKey === key) activeKey = null
    }
  }
  notify()
}

export function getActiveCompactionSummaryKey(): string | null {
  return activeKey
}

export function initCompactionSummaryPanel(options: { openPanel: () => void }): void {
  ensureTranscriptReadingMessages()
  openPanelCallback = options.openPanel
  if (typeof window !== 'undefined') {
    const w = window as any
    w.klausRegisterCompactionSummary = registerCompactionSummary
    w.klausActivateCompactionSummaryPanel = activateCompactionSummaryPanel
    w.klausCloseCompactionSummaryPanel = closeCompactionSummaryPanel
    w.klausActiveCompactionSummaryKey = getActiveCompactionSummaryKey
    w.klausClearCompactionSummaries = clearCompactionSummaries
    if (!langListenerBound) {
      langListenerBound = true
      window.addEventListener('klaus:lang-change', () => {
        langVersion += 1
        notify()
      })
    }
  }
}

export function resetCompactionSummaryPanelForTests(): void {
  documentsByKey.clear()
  loadingKeys.clear()
  activeKey = null
  cachedSnapshot = null
  mountedRoot?.unmount()
  mountedRoot = null
  mountedSection?.remove()
  mountedSection = null
}
