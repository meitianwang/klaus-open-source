import { useEffect, useRef, useState } from 'react'
import { StorageButton, StorageDialog } from '../settings/storage-dialog'

export interface CompanionOnboardingModalProps {
  open: boolean
  isZh: boolean
  completedPreviously?: boolean
  onClose(): void
  onComplete(): void
}

interface OnboardingStepMeta {
  id: number
  titleZh: string
  titleEn: string
  subtitleZh: string
  subtitleEn: string
  videoKind: 'welcome' | 'stop'
}

const ONBOARDING_STEPS: readonly OnboardingStepMeta[] = [
  {
    id: 1,
    titleZh: '1. 唤出悬浮控制岛',
    titleEn: '1. Summon the Floating Island',
    subtitleZh: '按下 ⌥ Space 或点击下方按钮唤出原生悬浮控制岛；协作过程中可随时语音或文字转向。',
    subtitleEn: 'Press ⌥ Space or click below to summon the native floating island; steer anytime by voice or text.',
    videoKind: 'welcome',
  },
  {
    id: 2,
    titleZh: '2. 随时急停与原位确认',
    titleEn: '2. Instant Stop & In-Place Confirm',
    subtitleZh: '连续按两次 Esc 或使用 ⌘⇧. 立即停止控屏；遇到原位确认药丸时按 Tab 放行或按 Esc 取消。',
    subtitleEn: 'Double-press Esc or use ⌘⇧. to stop immediately; press Tab to allow or Esc to cancel a confirm pill.',
    videoKind: 'stop',
  },
  {
    id: 3,
    titleZh: '3. 系统权限与就绪检查',
    titleEn: '3. System Permissions & Ready',
    subtitleZh: '确认录屏与辅助功能权限已开启，随后即可在任意桌面应用上方使用屏幕协作。',
    subtitleEn: 'Verify Screen Recording and Accessibility permissions so Screen Companion can operate over any app.',
    videoKind: 'welcome',
  },
]

function detectDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    const themeAttr = root.getAttribute('data-theme') || root.dataset?.theme || ''
    if (themeAttr === 'dark') return true
    if (themeAttr === 'light') return false
    if (root.classList.contains('dark')) return true
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches
    } catch {
      return false
    }
  }
  return false
}

export function onboardingVideoAssetPath(kind: 'welcome' | 'stop', dark: boolean): string {
  const variant = dark ? 'dark' : 'light'
  return `companion-onboarding/companion-${kind}-${variant}.mp4`
}

interface PermissionCheckSummary {
  accessibility: 'granted' | 'denied' | 'unknown'
  screenRecording: 'granted' | 'denied' | 'unknown'
  microphone: 'granted' | 'denied' | 'unknown'
}

export default function CompanionOnboardingModal({
  open,
  isZh,
  completedPreviously,
  onClose,
  onComplete,
}: CompanionOnboardingModalProps) {
  const [step, setStep] = useState(1)
  const [isDark, setIsDark] = useState<boolean>(() => detectDarkTheme())
  const [escCount, setEscCount] = useState(0)
  const lastEscAt = useRef(0)
  const [step1Done, setStep1Done] = useState(false)
  const [step2Done, setStep2Done] = useState(false)
  const [confirmDrillDone, setConfirmDrillDone] = useState(false)
  const [liveIslandStatus, setLiveIslandStatus] = useState<'idle' | 'opened' | 'active'>('idle')
  const [permissions, setPermissions] = useState<PermissionCheckSummary>({
    accessibility: 'unknown',
    screenRecording: 'unknown',
    microphone: 'unknown',
  })

  useEffect(() => {
    if (!open) return
    setIsDark(detectDarkTheme())
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onTheme = () => setIsDark(detectDarkTheme())
    try {
      mq.addEventListener?.('change', onTheme)
      return () => { mq.removeEventListener?.('change', onTheme) }
    } catch {
      return undefined
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    let stopped = false
    const applyLiveControlState = (snap: { mode?: string; status?: string } | null | undefined) => {
      if (stopped || !snap) return
      const isLiveCompanionStatus =
        snap.status === 'controlling' || snap.status === 'guiding' || snap.status === 'paused'
      if (snap.mode === 'control-companion' && isLiveCompanionStatus) {
        setLiveIslandStatus('active')
        setStep1Done(true)
        if (step === 2) setStep2Done(true)
      }
    }
    const pollControlState = async () => {
      try {
        const w = window as unknown as {
          klaus?: { settings?: { computerUse?: { controlState?: () => Promise<{ mode?: string; status?: string }> } } }
          settingsApi?: { computerUse?: { controlState?: () => Promise<{ mode?: string; status?: string }> } }
        }
        const cu = w.klaus?.settings?.computerUse ?? w.settingsApi?.computerUse
        if (typeof cu?.controlState !== 'function') return
        const snap = await cu.controlState()
        applyLiveControlState(snap)
      } catch { /* non-fatal outside host */ }
    }
    const pollPermissions = async () => {
      try {
        const w = window as unknown as {
          klaus?: { permissions?: { status?: () => Promise<Record<string, string>> } }
        }
        const raw = await w.klaus?.permissions?.status?.()
        if (!raw || stopped) return
        const norm = (v: unknown): 'granted' | 'denied' | 'unknown' =>
          v === 'granted' ? 'granted' : v === 'denied' ? 'denied' : 'unknown'
        setPermissions({
          accessibility: norm(raw.accessibility),
          screenRecording: norm(raw.screenRecording ?? raw.screen),
          microphone: norm(raw.microphone),
        })
      } catch { /* non-fatal outside host */ }
    }
    const onLivePracticeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ step?: number; status?: string; mode?: string }>).detail
      setLiveIslandStatus('active')
      if (!detail || detail.step === 1) setStep1Done(true)
      if (!detail || detail.step === 2 || step === 2) setStep2Done(true)
      if (detail?.mode || detail?.status) {
        applyLiveControlState({ mode: detail.mode ?? 'control-companion', status: detail.status })
      }
    }
    const wEvents = (window as unknown as {
      klaus?: { on?: { computerUseControlStateChanged?: (cb: (payload: { mode?: string; status?: string }) => void) => (() => void) } }
    }).klaus?.on
    const unsubControl = typeof wEvents?.computerUseControlStateChanged === 'function'
      ? wEvents.computerUseControlStateChanged(payload => { applyLiveControlState(payload) })
      : null
    window.addEventListener('klaus:companion-practice-event', onLivePracticeEvent)
    void pollControlState()
    void pollPermissions()
    const timer = window.setInterval(() => {
      void pollControlState()
      void pollPermissions()
    }, 1500)
    return () => {
      stopped = true
      window.clearInterval(timer)
      if (typeof unsubControl === 'function') unsubControl()
      window.removeEventListener('klaus:companion-practice-event', onLivePracticeEvent)
    }
  }, [open, step])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const now = performance.now()
        if (lastEscAt.current > 0 && now - lastEscAt.current <= 800) {
          setEscCount(2)
          setStep2Done(true)
          lastEscAt.current = 0
        } else {
          setEscCount(1)
          lastEscAt.current = now
        }
      } else if (event.key === 'Tab' && step === 2) {
        event.preventDefault()
        setConfirmDrillDone(true)
        setStep2Done(true)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, step])

  if (!open) return null

  const meta = ONBOARDING_STEPS[Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, step - 1))]!
  const videoSrc = onboardingVideoAssetPath(meta.videoKind, isDark)

  const handleOpenLiveIsland = () => {
    setLiveIslandStatus('opened')
    setStep1Done(true)
    try {
      const w = window as unknown as {
        klaus?: { settings?: { computerUse?: { openCompanion?: () => Promise<unknown> } } }
        settingsApi?: { computerUse?: { openCompanion?: () => Promise<unknown> } }
      }
      const cu = w.klaus?.settings?.computerUse ?? w.settingsApi?.computerUse
      void cu?.openCompanion?.()
    } catch { /* non-fatal outside host */ }
  }

  const handleOpenPermissionGuide = (kind: 'accessibility' | 'screenRecording' | 'microphone') => {
    try {
      const w = window as unknown as {
        klaus?: { permissions?: { open?: (target: string) => Promise<unknown> } }
      }
      void w.klaus?.permissions?.open?.(kind)
    } catch { /* non-fatal outside host */ }
  }

  const canProceed =
    (step === 1 && (step1Done || Boolean(completedPreviously)))
    || (step === 2 && (step2Done || Boolean(completedPreviously)))
    || step === 3

  const handleFinish = () => {
    onComplete()
    onClose()
  }

  const permBadge = (state: 'granted' | 'denied' | 'unknown') => {
    if (state === 'granted') {
      return { text: isZh ? '已授权' : 'Granted', color: '#059669', bg: 'rgba(16,185,129,0.14)' }
    }
    if (state === 'denied') {
      return { text: isZh ? '未开启' : 'Off', color: '#d97706', bg: 'rgba(245,158,11,0.14)' }
    }
    return { text: isZh ? '待检测' : 'Pending', color: 'inherit', bg: 'rgba(148,163,184,0.14)' }
  }

  return (
    <StorageDialog
      onClose={onClose}
      title={isZh ? '屏幕协作新手引导' : 'Screen Companion Onboarding'}
    >
      <div
        data-companion-onboarding-modal="true"
        data-step={String(step)}
        style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 440, maxWidth: 540 }}
      >
        <div style={{ display: 'flex', gap: 6 }}>
          {ONBOARDING_STEPS.map(item => {
            const active = item.id === step
            const done =
              (item.id === 1 && step1Done)
              || (item.id === 2 && step2Done)
              || (item.id === 3 && Boolean(completedPreviously))
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setStep(item.id)}
                style={{
                  flex: 1,
                  padding: '6px 8px',
                  borderRadius: 8,
                  border: active ? '1.5px solid #0ea5e9' : '1px solid rgba(148,163,184,0.28)',
                  background: done
                    ? 'rgba(16,185,129,0.14)'
                    : active
                      ? 'rgba(14,165,233,0.12)'
                      : 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                  fontWeight: active ? 700 : 500,
                  cursor: 'pointer',
                }}
              >
                {done ? '✓ ' : ''}{isZh ? `步骤 ${item.id}` : `Step ${item.id}`}
              </button>
            )
          })}
        </div>

        <div
          data-onboarding-media="true"
          style={{
            borderRadius: 12,
            overflow: 'hidden',
            border: '1px solid rgba(148,163,184,0.28)',
            background: isDark ? '#0f1522' : '#f1f5fc',
          }}
        >
          <video
            key={videoSrc}
            data-onboarding-video="true"
            data-theme-variant={isDark ? 'dark' : 'light'}
            src={videoSrc}
            autoPlay
            loop
            muted
            playsInline
            style={{
              display: 'block',
              width: '100%',
              aspectRatio: '2 / 1',
              objectFit: 'cover',
            }}
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <strong style={{ fontSize: 14 }}>{isZh ? meta.titleZh : meta.titleEn}</strong>
          <p style={{ margin: 0, fontSize: 12.5, opacity: 0.8, lineHeight: 1.55 }}>
            {isZh ? meta.subtitleZh : meta.subtitleEn}
          </p>
        </div>

        {step === 1 && (
          <div
            data-onboarding-step="1"
            style={{
              padding: 12,
              borderRadius: 10,
              border: '1px solid rgba(148,163,184,0.25)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <span style={{ fontSize: 12, opacity: 0.82 }}>
              {liveIslandStatus === 'active'
                ? (isZh ? '✓ 已检测到屏幕协作正在运行。' : '✓ Live Screen Companion activity detected.')
                : liveIslandStatus === 'opened'
                  ? (isZh ? '✓ 已唤出悬浮控制岛。' : '✓ Floating island summoned.')
                  : (isZh ? '点击右侧按钮或按 ⌥ Space 体验原生悬浮控制岛。' : 'Click the button or press ⌥ Space to summon the floating island.')}
            </span>
            <StorageButton data-open-live-island="true" onClick={handleOpenLiveIsland}>
              {isZh ? '唤出悬浮岛' : 'Open Island'}
            </StorageButton>
          </div>
        )}

        {step === 2 && (
          <div
            data-onboarding-step="2"
            style={{
              padding: 12,
              borderRadius: 10,
              border: '1px solid rgba(148,163,184,0.25)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>
                {isZh ? '交互演练：双击 Esc 急停 或 按 Tab 放行确认药丸' : 'Drill: Double-press Esc to stop or press Tab to confirm'}
              </span>
              <span style={{ fontSize: 11.5, color: step2Done ? '#059669' : 'inherit', fontWeight: 600 }}>
                {step2Done
                  ? (isZh ? '✓ 已完成' : '✓ Verified')
                  : escCount === 1
                    ? (isZh ? '再按一次 Esc…' : 'Press Esc once more…')
                    : (isZh ? '等待按键' : 'Waiting for key')}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <StorageButton
                onClick={() => {
                  setConfirmDrillDone(true)
                  setStep2Done(true)
                }}
              >
                {confirmDrillDone
                  ? (isZh ? '✓ 已演练 Tab 放行' : '✓ Tab Confirm Verified')
                  : (isZh ? '演练 Tab 放行' : 'Practice Tab Confirm')}
              </StorageButton>
              <span style={{ fontSize: 11.5, opacity: 0.72 }}>
                {isZh ? '移动物理鼠标或按键也会立即柔性让权。' : 'Moving your physical pointer or typing yields control immediately.'}
              </span>
            </div>
          </div>
        )}

        {step === 3 && (
          <div
            data-onboarding-step="3"
            style={{
              padding: 12,
              borderRadius: 10,
              border: '1px solid rgba(148,163,184,0.25)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {(
              [
                { key: 'screenRecording' as const, label: isZh ? '录屏与系统录音' : 'Screen Recording', state: permissions.screenRecording },
                { key: 'accessibility' as const, label: isZh ? '辅助功能' : 'Accessibility', state: permissions.accessibility },
                { key: 'microphone' as const, label: isZh ? '麦克风（语音转向）' : 'Microphone (Voice)', state: permissions.microphone },
              ]
            ).map(row => {
              const badge = permBadge(row.state)
              return (
                <div
                  key={row.key}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
                >
                  <span style={{ fontSize: 12.5, fontWeight: 500 }}>{row.label}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        padding: '2px 8px',
                        borderRadius: 999,
                        color: badge.color,
                        background: badge.bg,
                      }}
                    >
                      {badge.text}
                    </span>
                    {row.state !== 'granted' && (
                      <StorageButton onClick={() => handleOpenPermissionGuide(row.key)}>
                        {isZh ? '打开引导' : 'Open Guide'}
                      </StorageButton>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 6 }}>
          <span style={{ fontSize: 11.5, opacity: 0.65 }}>
            {completedPreviously
              ? (isZh ? '已完成过新手引导，可随时重看' : 'Previously completed — replay anytime')
              : (isZh ? `进度 ${step} / ${ONBOARDING_STEPS.length}` : `Progress ${step} / ${ONBOARDING_STEPS.length}`)}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            {step > 1 && (
              <StorageButton onClick={() => setStep(s => Math.max(1, s - 1))}>
                {isZh ? '上一步' : 'Back'}
              </StorageButton>
            )}
            {step < ONBOARDING_STEPS.length ? (
              <StorageButton onClick={() => setStep(s => Math.min(ONBOARDING_STEPS.length, s + 1))} disabled={!canProceed}>
                {isZh ? '下一步' : 'Next'}
              </StorageButton>
            ) : (
              <StorageButton onClick={handleFinish}>
                {isZh ? '完成引导' : 'Finish Onboarding'}
              </StorageButton>
            )}
          </div>
        </div>
      </div>
    </StorageDialog>
  )
}
