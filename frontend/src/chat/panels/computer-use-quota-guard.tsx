import { useCallback, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useT } from '../../i18n'
import styles from './computer-use-quota-guard.module.css'

export interface QuotaGuardCandidate {
  source: string
  modelRef: string
  remainingPercent: number
  supportsVision: boolean
  windowLabel?: string
}

export interface QuotaGuardNoticePayload {
  kind: 'notice'
  sessionId: string
  source: string
  usedPercent: number
  thresholdPercent: number
  windowLabel?: string
  estimated: boolean
  switchedTo?: string
}

export interface QuotaGuardPromptPayload {
  kind: 'prompt'
  promptId: string
  sessionId: string
  source: string
  usedPercent: number
  pausePercent: number
  windowLabel?: string
  estimated: boolean
  voiceMuted: boolean
  candidates: QuotaGuardCandidate[]
}

export interface QuotaGuardResolvedPayload {
  kind: 'resolved'
  promptId: string
  decision: string
}

export type QuotaGuardEventPayload =
  | QuotaGuardNoticePayload
  | QuotaGuardPromptPayload
  | QuotaGuardResolvedPayload

export interface QuotaGuardBridge {
  subscribe: (handler: (event: QuotaGuardEventPayload) => void) => () => void
  respond: (payload: { promptId: string; decision: 'continue' | 'continue_with_mic' | 'switch_model' | 'stop'; modelRef?: string }) => Promise<unknown>
}

function defaultBridge(): QuotaGuardBridge | null {
  const klaus = (window as any).klaus
  if (typeof klaus?.on?.computerUseQuotaGuardEvent !== 'function' || typeof klaus?.settings?.computerUse?.respondQuotaGuard !== 'function') {
    return null
  }
  return {
    subscribe: handler => klaus.on.computerUseQuotaGuardEvent((raw: unknown) => {
      if (raw && typeof raw === 'object' && typeof (raw as any).kind === 'string') {
        handler(raw as QuotaGuardEventPayload)
      }
    }),
    respond: payload => klaus.settings.computerUse.respondQuotaGuard(payload),
  }
}

export function ComputerUseQuotaGuardController({ bridge }: { bridge: QuotaGuardBridge }) {
  const t = useT()
  const [notice, setNotice] = useState<QuotaGuardNoticePayload | null>(null)
  const [prompt, setPrompt] = useState<QuotaGuardPromptPayload | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = bridge.subscribe(event => {
      if (event.kind === 'notice') {
        setNotice(event)
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => setNotice(null), 20_000)
      } else if (event.kind === 'prompt') {
        setPrompt(event)
        setBusy(false)
      } else if (event.kind === 'resolved') {
        setPrompt(current => current?.promptId === event.promptId ? null : current)
        setBusy(false)
      }
    })
    return () => {
      if (timer) clearTimeout(timer)
      off()
    }
  }, [bridge])

  const sendDecision = useCallback(async (decision: 'continue' | 'continue_with_mic' | 'switch_model' | 'stop', modelRef?: string) => {
    if (!prompt || busy) return
    setBusy(true)
    try {
      await bridge.respond({ promptId: prompt.promptId, decision, ...(modelRef ? { modelRef } : {}) })
      setPrompt(null)
    } finally {
      setBusy(false)
    }
  }, [bridge, busy, prompt])

  if (!notice && !prompt) return null

  return (
    <div className={styles.host} data-computer-use-quota-guard="true">
      {notice && (
        <div className={styles.notice} role="status" data-quota-guard-notice="true">
          <span>
            {notice.switchedTo
              ? t('computer_use_quota_notice_switched').replace('{model}', notice.switchedTo)
              : (notice.estimated ? t('computer_use_quota_notice_estimated') : t('computer_use_quota_notice_title'))
                  .replace('{percent}', String(Math.round(notice.usedPercent)))}
          </span>
          <button type="button" className={styles.closeBtn} onClick={() => setNotice(null)}>
            {t('computer_use_quota_prompt_dismiss')}
          </button>
        </div>
      )}
      {prompt && (
        <div className={styles.prompt} role="alertdialog" aria-labelledby="cu-quota-prompt-title" data-quota-guard-prompt={prompt.promptId}>
          <h3 id="cu-quota-prompt-title" className={styles.promptTitle}>
            {t('computer_use_quota_prompt_title').replace('{percent}', String(Math.round(prompt.usedPercent)))}
          </h3>
          <p className={styles.promptBody}>
            {(prompt.estimated ? t('computer_use_quota_prompt_body_estimated') : t('computer_use_quota_prompt_body'))
              .replace('{source}', prompt.source)
              .replace('{window}', prompt.windowLabel ?? 'window')
              .replace('{percent}', String(Math.round(prompt.usedPercent)))}
          </p>
          {prompt.voiceMuted && (
            <div className={styles.micNotice} data-quota-guard-mic-muted="true">
              {t('computer_use_quota_prompt_mic_muted')}
            </div>
          )}
          {prompt.candidates.length > 0 && (
            <div className={styles.candidates}>
              <span className={styles.candidatesLabel}>{t('computer_use_quota_prompt_candidates')}</span>
              {prompt.candidates.map(candidate => (
                <button
                  key={candidate.modelRef}
                  type="button"
                  className={styles.candidateBtn}
                  data-quota-candidate={candidate.modelRef}
                  disabled={busy}
                  onClick={() => void sendDecision('switch_model', candidate.modelRef)}
                >
                  <span>{candidate.modelRef}</span>
                  <span className={styles.candidateMeta}>
                    {t('computer_use_quota_prompt_remaining').replace('{percent}', String(Math.round(candidate.remainingPercent)))}
                    {!candidate.supportsVision ? ` · ${t('computer_use_quota_prompt_no_vision')}` : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className={styles.actions}>
            {prompt.voiceMuted ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                data-quota-decision="continue_with_mic"
                disabled={busy}
                onClick={() => void sendDecision('continue_with_mic')}
              >
                {t('computer_use_quota_prompt_continue_mic')}
              </button>
            ) : null}
            <button
              type="button"
              className={`${styles.btn} ${prompt.voiceMuted ? '' : styles.btnPrimary}`}
              data-quota-decision="continue"
              disabled={busy}
              onClick={() => void sendDecision('continue')}
            >
              {t('computer_use_quota_prompt_continue')}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              data-quota-decision="stop"
              disabled={busy}
              onClick={() => void sendDecision('stop')}
            >
              {t('computer_use_quota_prompt_stop')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

let mountedHost: { root: Root; container: HTMLDivElement } | null = null

export function mountComputerUseQuotaGuard(bridge?: QuotaGuardBridge): () => void {
  const resolved = bridge ?? defaultBridge()
  if (!resolved || typeof document === 'undefined' || !document.body) return () => {}
  if (mountedHost && !bridge) return () => {}
  if (mountedHost) {
    mountedHost.root.unmount()
    mountedHost.container.remove()
    mountedHost = null
  }
  const container = document.createElement('div')
  container.id = 'klaus-computer-use-quota-guard-root'
  document.body.appendChild(container)
  const root = createRoot(container)
  root.render(<ComputerUseQuotaGuardController bridge={resolved} />)
  mountedHost = { root, container }
  return () => {
    if (mountedHost?.root === root) {
      root.unmount()
      container.remove()
      mountedHost = null
    }
  }
}
