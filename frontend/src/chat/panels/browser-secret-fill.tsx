// Masked sensitive-input dialog for built-in browser tasks.
//
// Plaintext entered here is sent once over the owning-window IPC channel to
// the host and injected directly into the target webpage element. The input
// state and DOM element value are wiped immediately upon submit, cancel,
// request switch, external cancellation, or unmount.

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  BrowserSecretFillAnswer,
  BrowserSecretFillAnswerAck,
  BrowserSecretFillCancelled,
  BrowserSecretFillKind,
  BrowserSecretFillRequest,
} from '../../../../contracts/browser-secret-fill'
import { ModalPortal } from '../../components/ModalPortal'
import {
  useBrowserSecretFillText,
  type BrowserSecretFillCopyKey,
} from '../../i18n/browser-secret-fill-messages'
import styles from './browser-secret-fill.module.css'

export interface BrowserSecretFillBridge {
  onSecretFillRequest(cb: (request: BrowserSecretFillRequest) => void): () => void
  onSecretFillCancelled?(cb: (event: BrowserSecretFillCancelled) => void): () => void
  answerSecretFill(payload: BrowserSecretFillAnswer): Promise<BrowserSecretFillAnswerAck>
}

function defaultSecretFillBridge(): BrowserSecretFillBridge | undefined {
  const browserUse = (window as unknown as {
    klaus?: { browserUse?: Partial<BrowserSecretFillBridge> }
  }).klaus?.browserUse
  if (!browserUse || typeof browserUse.onSecretFillRequest !== 'function' || typeof browserUse.answerSecretFill !== 'function') {
    return undefined
  }
  return browserUse as BrowserSecretFillBridge
}

function kindCopyKey(kind: BrowserSecretFillKind): BrowserSecretFillCopyKey {
  switch (kind) {
    case 'password': return 'secret_fill_kind_password'
    case 'otp': return 'secret_fill_kind_otp'
    case 'pin': return 'secret_fill_kind_pin'
    case 'api_key': return 'secret_fill_kind_api_key'
    default: return 'secret_fill_kind_secret'
  }
}

function errorKeyForStatus(status: BrowserSecretFillAnswerAck['status']): BrowserSecretFillCopyKey {
  switch (status) {
    case 'origin_changed': return 'secret_fill_error_origin_changed'
    case 'expired': return 'secret_fill_error_expired'
    case 'invalid_target': return 'secret_fill_error_invalid_target'
    default: return 'secret_fill_error_failed'
  }
}

export interface BrowserSecretFillDialogProps {
  request: BrowserSecretFillRequest
  queuedCount?: number
  initialError?: string | null
  initialRevealed?: boolean
  initialValue?: string
  onSubmit: (value: string) => Promise<BrowserSecretFillAnswerAck>
  onCancel: () => Promise<void> | void
  onDismiss: () => void
}

export function BrowserSecretFillDialog({
  request,
  queuedCount = 0,
  initialError = null,
  initialRevealed = false,
  initialValue = '',
  onSubmit,
  onCancel,
  onDismiss,
}: BrowserSecretFillDialogProps) {
  const copy = useBrowserSecretFillText()
  const titleId = useId()
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState(initialValue)
  const [revealed, setRevealed] = useState(initialRevealed)
  const [submitting, setSubmitting] = useState(false)
  const [terminalError, setTerminalError] = useState<string | null>(initialError)
  const [validationError, setValidationError] = useState<string | null>(null)

  const wipeSecret = useCallback(() => {
    setValue('')
    setRevealed(false)
    if (inputRef.current) inputRef.current.value = ''
  }, [])

  // Reset and focus whenever the active request changes; wipe on unmount.
  useEffect(() => {
    setValue(initialValue)
    setRevealed(initialRevealed)
    setSubmitting(false)
    setTerminalError(initialError)
    setValidationError(null)
    if (!initialError) {
      inputRef.current?.focus()
    }
    return () => {
      if (inputRef.current) inputRef.current.value = ''
    }
  }, [request.requestId, initialError, initialRevealed, initialValue])

  const handleCancel = useCallback(() => {
    if (submitting) return
    wipeSecret()
    if (terminalError) {
      onDismiss()
      return
    }
    void Promise.resolve(onCancel()).finally(() => onDismiss())
  }, [onCancel, onDismiss, submitting, terminalError, wipeSecret])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      handleCancel()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [handleCancel])

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (submitting || terminalError) return
    if (!value.length) {
      setValidationError(copy('secret_fill_error_empty'))
      inputRef.current?.focus()
      return
    }
    const secret = value
    // Wipe state and DOM immediately before crossing IPC.
    wipeSecret()
    setValidationError(null)
    setSubmitting(true)
    try {
      const ack = await onSubmit(secret)
      if (ack.ok && ack.status === 'filled') {
        onDismiss()
        return
      }
      setTerminalError(copy(errorKeyForStatus(ack.status)))
    } catch {
      setTerminalError(copy('secret_fill_error_failed'))
    } finally {
      setSubmitting(false)
    }
  }

  const displayError = terminalError ?? validationError
  const hostLine = request.hostname || request.origin
  const kindLabel = copy(kindCopyKey(request.kind))

  return (
    <ModalPortal>
      <div
        className={styles.overlay}
        data-browser-secret-fill-dialog={request.requestId}
        data-klaus-native-suspend=""
      >
        <div
          className={styles.backdrop}
          aria-hidden="true"
          onClick={handleCancel}
        />
        <form
          className={styles.card}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          onSubmit={event => { void handleSubmit(event) }}
        >
          <div className={styles.header}>
            <div className={styles['title-group']}>
              <span className={styles['shield-icon']} aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <rect x="9" y="10.5" width="6" height="5" rx="1" />
                  <path d="M10.5 10.5V9a1.5 1.5 0 0 1 3 0v1.5" />
                </svg>
              </span>
              <div className={styles['title-text']}>
                <h2 className={styles.title} id={titleId}>{copy('secret_fill_title')}</h2>
                <p className={styles.subtitle}>{copy('secret_fill_verify_site')}</p>
              </div>
            </div>
            {queuedCount > 0 && (
              <span className={styles['queue-pill']} data-secret-fill-queue-count={queuedCount}>
                {copy('secret_fill_queue_more', { count: queuedCount })}
              </span>
            )}
          </div>

          <div className={styles['site-card']} data-secret-fill-origin={request.origin}>
            <div className={styles['site-top']}>
              <span className={styles['site-caption']}>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
                <span>{copy('secret_fill_target_site_label')}</span>
              </span>
              <span className={styles['kind-badge']}>{kindLabel}</span>
            </div>
            <div className={styles['site-host']} data-secret-fill-host="">{hostLine}</div>
            <div className={styles['site-url']} data-secret-fill-url="">{request.pageUrl || request.origin}</div>
            {request.pageTitle && (
              <div className={styles['site-page-title']}>{request.pageTitle}</div>
            )}
          </div>

          {!terminalError && (
            <div className={styles['field-section']}>
              <div className={styles['field-label-row']}>
                <label className={styles['field-label']} htmlFor={inputId}>
                  {request.fieldLabel}
                </label>
              </div>
              {request.fieldHint && (
                <p className={styles['field-hint']}>{request.fieldHint}</p>
              )}
              <div className={`${styles['input-wrap']}${validationError ? ` ${styles['has-error']}` : ''}`}>
                <input
                  ref={inputRef}
                  id={inputId}
                  data-secret-fill-input=""
                  className={styles.input}
                  type={revealed ? 'text' : 'password'}
                  value={value}
                  disabled={submitting}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder={copy('secret_fill_input_placeholder')}
                  onChange={event => {
                    setValue(event.target.value)
                    if (validationError) setValidationError(null)
                  }}
                />
                <button
                  type="button"
                  data-secret-fill-toggle=""
                  className={styles['toggle-btn']}
                  disabled={submitting}
                  aria-pressed={revealed}
                  aria-label={copy(revealed ? 'secret_fill_hide_value' : 'secret_fill_show_value')}
                  onClick={() => setRevealed(prev => !prev)}
                >
                  {revealed ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )}
                </button>
              </div>
              {request.submit && (
                <div className={styles['auto-submit-note']}>{copy('secret_fill_auto_submit_note')}</div>
              )}
            </div>
          )}

          {displayError && (
            <div className={styles['error-banner']} role="alert" data-secret-fill-error="">
              {displayError}
            </div>
          )}

          <div className={styles['privacy-note']}>
            <span className={styles['privacy-icon']} aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="16" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12.01" y2="8" />
              </svg>
            </span>
            <span>{copy('secret_fill_privacy_note')}</span>
          </div>

          <div className={styles.footer}>
            {terminalError ? (
              <button
                type="button"
                data-secret-fill-close=""
                className={`${styles.btn} ${styles['btn-primary']}`}
                onClick={handleCancel}
              >
                {copy('secret_fill_close')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-secret-fill-cancel=""
                  className={`${styles.btn} ${styles['btn-secondary']}`}
                  disabled={submitting}
                  onClick={handleCancel}
                >
                  {copy('secret_fill_cancel')}
                </button>
                <button
                  type="submit"
                  data-secret-fill-confirm=""
                  className={`${styles.btn} ${styles['btn-primary']}`}
                  disabled={submitting || value.length === 0}
                >
                  {copy(submitting ? 'secret_fill_submitting' : 'secret_fill_confirm')}
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </ModalPortal>
  )
}

interface HostQueueState {
  active: BrowserSecretFillRequest | null
  queue: BrowserSecretFillRequest[]
  forcedError: string | null
}

function BrowserSecretFillController({ bridge }: { bridge: BrowserSecretFillBridge }) {
  const copy = useBrowserSecretFillText()
  const [state, setState] = useState<HostQueueState>({ active: null, queue: [], forcedError: null })
  const copyRef = useRef(copy)
  copyRef.current = copy

  useEffect(() => {
    const offRequest = bridge.onSecretFillRequest(request => {
      if (!request || typeof request.requestId !== 'string') return
      setState(prev => {
        if (prev.active?.requestId === request.requestId) return prev
        if (prev.queue.some(item => item.requestId === request.requestId)) return prev
        if (!prev.active) return { active: request, queue: prev.queue, forcedError: null }
        return { ...prev, queue: [...prev.queue, request] }
      })
    })
    const offCancelled = bridge.onSecretFillCancelled?.(event => {
      if (!event || typeof event.requestId !== 'string') return
      setState(prev => {
        const nextQueue = prev.queue.filter(item => item.requestId !== event.requestId)
        if (prev.active?.requestId !== event.requestId) {
          return nextQueue.length === prev.queue.length ? prev : { ...prev, queue: nextQueue }
        }
        // Keep the dialog open with a clear anti-phishing notice if the page
        // navigated cross-origin while the user was looking at the prompt.
        if (event.reason === 'origin_changed') {
          return {
            active: prev.active,
            queue: nextQueue,
            forcedError: copyRef.current('secret_fill_error_origin_changed'),
          }
        }
        const [nextActive = null, ...rest] = nextQueue
        return { active: nextActive, queue: rest, forcedError: null }
      })
    })
    return () => {
      offRequest()
      offCancelled?.()
    }
  }, [bridge])

  const dismissActive = useCallback(() => {
    setState(prev => {
      const [nextActive = null, ...rest] = prev.queue
      return { active: nextActive, queue: rest, forcedError: null }
    })
  }, [])

  if (!state.active) return null

  const active = state.active
  return (
    <BrowserSecretFillDialog
      key={active.requestId}
      request={active}
      queuedCount={state.queue.length}
      initialError={state.forcedError}
      onSubmit={value => bridge.answerSecretFill({
        requestId: active.requestId,
        sessionId: active.sessionId,
        action: 'submit',
        value,
      })}
      onCancel={async () => {
        try {
          await bridge.answerSecretFill({
            requestId: active.requestId,
            sessionId: active.sessionId,
            action: 'cancel',
          })
        } catch {
          // Dismissing an already-expired prompt is benign.
        }
      }}
      onDismiss={dismissActive}
    />
  )
}

let mountedHost: { root: Root; container: HTMLDivElement } | null = null

export function mountBrowserSecretFillDialogs(bridge?: BrowserSecretFillBridge): () => void {
  const resolved = bridge ?? defaultSecretFillBridge()
  if (!resolved || typeof document === 'undefined' || !document.body) return () => {}
  if (mountedHost && !bridge) return () => {}
  if (mountedHost) {
    mountedHost.root.unmount()
    mountedHost.container.remove()
    mountedHost = null
  }
  const container = document.createElement('div')
  container.id = 'klaus-browser-secret-fill-root'
  document.body.appendChild(container)
  const root = createRoot(container)
  root.render(<BrowserSecretFillController bridge={resolved} />)
  mountedHost = { root, container }
  return () => {
    if (mountedHost?.root === root) {
      root.unmount()
      container.remove()
      mountedHost = null
    }
  }
}
