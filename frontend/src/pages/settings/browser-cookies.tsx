import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  extractHttpHost,
  filterCookiesForActiveHost,
  filterCookieSitesByQuery,
  type BrowserCookieDeleteRequest,
  type BrowserCookieItem,
  type BrowserCookiesDeleteResult,
  type BrowserCookiesSnapshot,
  type BrowserCookieSiteGroup,
} from '../../../../contracts/browser-cookies'
import { ModalPortal } from '../../components/ModalPortal'
import { intlLocale } from '../../i18n'
import { useBrowserCookiesText } from '../../i18n/browser-cookies-messages'
import styles from './browser-cookies.module.css'

export interface BrowserCookiesUiApi {
  cookies(options?: { query?: string; activeUrl?: string }): Promise<BrowserCookiesSnapshot | { ok: false; error?: string }>
  deleteCookies(target: BrowserCookieDeleteRequest): Promise<BrowserCookiesDeleteResult | { ok: false; error?: string }>
}

function defaultCookiesApi(): BrowserCookiesUiApi | undefined {
  const win = window as unknown as {
    klaus?: { settings?: { browserUse?: BrowserCookiesUiApi } }
    settingsApi?: { browserUse?: BrowserCookiesUiApi }
  }
  return win.klaus?.settings?.browserUse ?? win.settingsApi?.browserUse
}

function notifyToast(message: string): void {
  const win = window as unknown as { showToast?: (msg: string) => void }
  win.showToast?.(message)
}

function formatCookieExpiry(locale: string, cookie: BrowserCookieItem, sessionLabel: string): string {
  if (cookie.session || cookie.expiresAt === null || !Number.isFinite(cookie.expiresAt)) {
    return sessionLabel
  }
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(cookie.expiresAt))
  } catch {
    return sessionLabel
  }
}

function sameSiteBadge(sameSite: BrowserCookieItem['sameSite']): string | null {
  if (sameSite === 'lax') return 'SameSite=Lax'
  if (sameSite === 'strict') return 'SameSite=Strict'
  if (sameSite === 'no_restriction') return 'SameSite=None'
  return null
}

export interface BrowserCookiesManagerProps {
  api?: BrowserCookiesUiApi
  activeUrl?: string | null
  initialSnapshot?: BrowserCookiesSnapshot | null
  onBack?: () => void
}

export function BrowserCookiesManager({
  api,
  activeUrl,
  initialSnapshot = null,
  onBack,
}: BrowserCookiesManagerProps) {
  const copy = useBrowserCookiesText()
  const locale = intlLocale()
  const activeHost = useMemo(() => extractHttpHost(activeUrl), [activeUrl])
  const [scope, setScope] = useState<'current' | 'all'>(() => (activeHost ? 'current' : 'all'))
  const [query, setQuery] = useState('')
  const [snapshot, setSnapshot] = useState<BrowserCookiesSnapshot | null>(initialSnapshot)
  const [loading, setLoading] = useState(initialSnapshot === null)
  const [error, setError] = useState('')
  const [busyKey, setBusyKey] = useState('')
  const [expandedSites, setExpandedSites] = useState<Record<string, boolean>>(() =>
    activeHost ? { [activeHost]: true } : {},
  )
  const requestSeq = useRef(0)

  useEffect(() => {
    setScope(activeHost ? 'current' : 'all')
    if (activeHost) {
      setExpandedSites(prev => ({ ...prev, [activeHost]: true }))
    }
  }, [activeHost])

  const load = useCallback(async () => {
    const service = api ?? defaultCookiesApi()
    if (!service?.cookies) {
      setLoading(false)
      setError(copy('site_cookies_load_failed'))
      return
    }
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    try {
      const reply = await service.cookies(activeUrl ? { activeUrl } : {})
      if (seq !== requestSeq.current) return
      if (!reply || reply.ok === false || !Array.isArray((reply as BrowserCookiesSnapshot).sites)) {
        setError(String((reply as { error?: string } | null)?.error || copy('site_cookies_load_failed')))
        return
      }
      setSnapshot(reply as BrowserCookiesSnapshot)
    } catch (err: unknown) {
      if (seq === requestSeq.current) {
        setError(err instanceof Error && err.message ? err.message : copy('site_cookies_load_failed'))
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [activeUrl, api, copy])

  useEffect(() => {
    if (initialSnapshot !== null) return
    void load()
    return () => { requestSeq.current += 1 }
  }, [initialSnapshot, load])

  const visibleSites = useMemo<BrowserCookieSiteGroup[]>(() => {
    const allSites = snapshot?.sites ?? []
    const scoped = scope === 'current' && activeHost
      ? filterCookiesForActiveHost(allSites, activeHost)
      : allSites
    return filterCookieSitesByQuery(scoped, query)
  }, [activeHost, query, scope, snapshot])

  const visibleCookieTotal = useMemo(
    () => visibleSites.reduce((sum, site) => sum + site.cookieCount, 0),
    [visibleSites],
  )

  const handleClearSite = useCallback(async (site: string) => {
    const service = api ?? defaultCookiesApi()
    if (!service?.deleteCookies || busyKey) return
    const actionKey = `site:${site}`
    setBusyKey(actionKey)
    setError('')
    try {
      const reply = await service.deleteCookies({ site })
      if (!reply || reply.ok === false) {
        setError(String((reply as { error?: string } | null)?.error || copy('site_cookies_delete_failed')))
        return
      }
      setSnapshot(reply.snapshot)
      notifyToast(copy('site_cookies_cleared_toast', { site, count: reply.removedCount }))
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : copy('site_cookies_delete_failed'))
    } finally {
      setBusyKey('')
    }
  }, [api, busyKey, copy])

  const handleDeleteCookie = useCallback(async (site: string, cookie: BrowserCookieItem) => {
    const service = api ?? defaultCookiesApi()
    if (!service?.deleteCookies || busyKey) return
    const actionKey = `cookie:${cookie.id}`
    setBusyKey(actionKey)
    setError('')
    try {
      const reply = await service.deleteCookies({
        site,
        cookie: {
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
          secure: cookie.secure,
          hostOnly: cookie.hostOnly,
        },
      })
      if (!reply || reply.ok === false) {
        setError(String((reply as { error?: string } | null)?.error || copy('site_cookies_delete_failed')))
        return
      }
      setSnapshot(reply.snapshot)
      notifyToast(copy('site_cookies_deleted_one_toast', { site, name: cookie.name }))
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : copy('site_cookies_delete_failed'))
    } finally {
      setBusyKey('')
    }
  }, [api, busyKey, copy])

  const toggleSite = (site: string, defaultOpen: boolean) => {
    setExpandedSites(current => ({
      ...current,
      [site]: current[site] === undefined ? !defaultOpen : !current[site],
    }))
  }

  return (
    <div className={styles['cookies-shell']} data-browser-cookies-manager="1">
      {onBack && (
        <div className={styles['cookies-back-row']}>
          <button type="button" className="btn-sm" onClick={onBack}>{copy('site_cookies_back')}</button>
        </div>
      )}

      <div className={styles['cookies-note']}>{copy('site_cookies_privacy_note')}</div>

      <div className={styles['cookies-controls']}>
        {activeHost && (
          <div className={styles['cookies-scope-tabs']} role="group" aria-label={copy('site_cookies_title')}>
            <button
              type="button"
              data-cookie-scope="current"
              aria-pressed={scope === 'current'}
              className={`${styles['cookies-scope-tab']} ${scope === 'current' ? styles['is-active'] : ''}`}
              onClick={() => setScope('current')}
            >
              {copy('site_cookies_scope_current')}
            </button>
            <button
              type="button"
              data-cookie-scope="all"
              aria-pressed={scope === 'all'}
              className={`${styles['cookies-scope-tab']} ${scope === 'all' ? styles['is-active'] : ''}`}
              onClick={() => setScope('all')}
            >
              {copy('site_cookies_scope_all')}
            </button>
          </div>
        )}
        <input
          type="search"
          data-cookie-search="1"
          className={styles['cookies-search']}
          value={query}
          placeholder={copy('site_cookies_search_placeholder')}
          aria-label={copy('site_cookies_search_placeholder')}
          onChange={event => setQuery(event.target.value)}
        />
        <button
          type="button"
          data-cookie-refresh="1"
          className={styles['cookies-btn']}
          disabled={loading || Boolean(busyKey)}
          onClick={() => { void load() }}
        >
          {copy('site_cookies_refresh')}
        </button>
      </div>

      <div className={styles['cookies-summary-bar']}>
        <span>{copy('site_cookies_summary', { sites: visibleSites.length, cookies: visibleCookieTotal })}</span>
        {activeHost && scope === 'current' && (
          <span className={styles['cookies-host-pill']} data-cookie-active-host={activeHost}>{activeHost}</span>
        )}
      </div>

      {error && (
        <div className={styles['cookies-error']} role="alert">
          <span>{error}</span>
          <button type="button" className={styles['cookies-btn']} onClick={() => { void load() }}>
            {copy('site_cookies_retry')}
          </button>
        </div>
      )}

      {loading && !snapshot ? (
        <div className={styles['cookies-empty']} role="status">{copy('site_cookies_loading')}</div>
      ) : visibleSites.length === 0 ? (
        <div className={styles['cookies-empty']} data-cookies-empty="1">
          {query.trim()
            ? copy('site_cookies_empty_search')
            : scope === 'current' && activeHost
              ? copy('site_cookies_empty_current', { host: activeHost })
              : copy('site_cookies_empty_all')}
        </div>
      ) : (
        <div className={styles['cookies-list']}>
          {visibleSites.map((group, index) => {
            const defaultOpen = (scope === 'current' && index === 0) || Boolean(query.trim()) || visibleSites.length === 1
            const expanded = expandedSites[group.site] ?? defaultOpen
            const clearingSite = busyKey === `site:${group.site}`
            return (
              <div className={styles['cookies-site']} key={group.site} data-cookie-site={group.site}>
                <div className={styles['cookies-site-header']}>
                  <button
                    type="button"
                    className={styles['cookies-site-toggle']}
                    data-cookie-site-toggle={group.site}
                    aria-expanded={expanded}
                    onClick={() => toggleSite(group.site, defaultOpen)}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      fill="none"
                      aria-hidden="true"
                      className={`${styles['cookies-chevron']} ${expanded ? styles['cookies-chevron-open'] : ''}`}
                    >
                      <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <div className={styles['cookies-site-main']}>
                      <div className={styles['cookies-site-name']}>{group.site}</div>
                      <div className={styles['cookies-site-meta']}>
                        <span>
                          {group.cookieCount === 1
                            ? copy('site_cookies_count_one')
                            : copy('site_cookies_count_many', { count: group.cookieCount })}
                        </span>
                        {group.sessionCount > 0 && (
                          <span>{copy('site_cookies_session_count', { count: group.sessionCount })}</span>
                        )}
                        {group.persistentCount > 0 && (
                          <span>{copy('site_cookies_persistent_count', { count: group.persistentCount })}</span>
                        )}
                        {group.secureCount > 0 && (
                          <span>{copy('site_cookies_secure_count', { count: group.secureCount })}</span>
                        )}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    data-clear-site={group.site}
                    className={`${styles['cookies-btn']} ${styles['cookies-btn-danger']}`}
                    disabled={Boolean(busyKey)}
                    onClick={() => { void handleClearSite(group.site) }}
                  >
                    {clearingSite ? copy('site_cookies_clearing_site') : copy('site_cookies_clear_site')}
                  </button>
                </div>

                {expanded && (
                  <div className={styles['cookies-items']}>
                    <div className={`${styles['cookies-item-row']} ${styles['cookies-item-head']}`}>
                      <span>{copy('site_cookies_col_name')}</span>
                      <span>{copy('site_cookies_col_scope')}</span>
                      <span>{copy('site_cookies_col_expires')}</span>
                      <span />
                    </div>
                    {group.cookies.map(cookie => {
                      const sameSite = sameSiteBadge(cookie.sameSite)
                      return (
                        <div className={styles['cookies-item-row']} key={cookie.id} data-cookie-row={cookie.name}>
                          <span className={styles['cookies-item-name']}>{cookie.name}</span>
                          <span className={styles['cookies-item-scope']}>
                            <span className={styles['cookies-item-domain']}>{cookie.domain}</span>
                            <span className={styles['cookies-item-path']}>{cookie.path}</span>
                          </span>
                          <span className={styles['cookies-item-meta']}>
                            <span className={styles['cookies-item-expires']}>
                              {formatCookieExpiry(locale, cookie, copy('site_cookies_session_badge'))}
                            </span>
                            <span className={styles['cookies-badges']}>
                              {cookie.secure && <span className={styles['cookies-badge']}>Secure</span>}
                              {cookie.httpOnly && <span className={styles['cookies-badge']}>HttpOnly</span>}
                              <span className={styles['cookies-badge']}>
                                {cookie.hostOnly ? copy('site_cookies_host_only') : copy('site_cookies_subdomains')}
                              </span>
                              {sameSite && <span className={styles['cookies-badge']}>{sameSite}</span>}
                            </span>
                          </span>
                          <button
                            type="button"
                            data-delete-cookie={cookie.name}
                            className={styles['cookies-delete-one']}
                            disabled={Boolean(busyKey)}
                            aria-label={`${copy('site_cookies_delete_one')} ${cookie.name}`}
                            onClick={() => { void handleDeleteCookie(group.site, cookie) }}
                          >
                            {copy('site_cookies_delete_one')}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function BrowserSiteCookiesModal({
  activeUrl,
  api,
  initialSnapshot = null,
  onClose,
}: {
  activeUrl?: string | null
  api?: BrowserCookiesUiApi
  initialSnapshot?: BrowserCookiesSnapshot | null
  onClose: () => void
}) {
  const copy = useBrowserCookiesText()
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    dialogRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <ModalPortal>
      <div
        className="kls-modal-overlay"
        data-browser-cookies-overlay="1"
        onClick={event => { if (event.target === event.currentTarget) onClose() }}
      >
        <div
          className={`kls-modal ${styles['cookies-modal']}`}
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          data-browser-cookies-dialog="1"
          tabIndex={-1}
        >
          <div className="kls-modal-head">
            <div>
              <h2 className="kls-modal-title" id={titleId}>{copy('site_cookies_title')}</h2>
              <p className="kls-modal-subtitle">{copy('site_cookies_modal_subtitle')}</p>
            </div>
            <button
              type="button"
              className="kls-modal-close"
              aria-label={copy('site_cookies_close')}
              onClick={onClose}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="kls-modal-body">
            <BrowserCookiesManager api={api} activeUrl={activeUrl} initialSnapshot={initialSnapshot} />
          </div>
          <div className="kls-modal-foot">
            <button type="button" className={styles['cookies-btn']} onClick={onClose}>
              {copy('site_cookies_close')}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  )
}

export interface BrowserCookiesModalHandle {
  close(): void
}

export function mountBrowserCookiesModal(options: {
  mount: HTMLElement
  activeUrl?: string | null
  api?: BrowserCookiesUiApi
  onClosed: () => void
}): BrowserCookiesModalHandle {
  let closed = false
  let root: Root | null = createRoot(options.mount)
  const close = () => {
    if (closed) return
    closed = true
    const currentRoot = root
    root = null
    queueMicrotask(() => {
      currentRoot?.unmount()
      options.onClosed()
    })
  }
  root.render(
    <BrowserSiteCookiesModal
      activeUrl={options.activeUrl}
      api={options.api}
      onClose={close}
    />,
  )
  return { close }
}
