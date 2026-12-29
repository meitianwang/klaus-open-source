import { useEffect, useRef, useState } from 'react'
import { StorageButton, StorageDialog } from '../settings/storage-dialog'

export interface CompanionOnboardingModalProps {
  open: boolean
  isZh: boolean
  completedPreviously?: boolean
  onClose(): void
  onComplete(): void
}

interface PracticeStepMeta {
  id: number
  titleZh: string
  titleEn: string
  subtitleZh: string
  subtitleEn: string
}

const PRACTICE_STEPS: readonly PracticeStepMeta[] = [
  {
    id: 1,
    titleZh: '1. 报销单批量填表沙盒',
    titleEn: '1. Expense Form Batch Sandbox',
    subtitleZh: '体验单次批量连打填充商户、金额与分类，并在提交前暂停等待确认（双击 Esc 可随时急停）。',
    subtitleEn: 'Experience single-batch form fill (merchant, amount, category) pausing before submit (Double-Esc stops anytime).',
  },
  {
    id: 2,
    titleZh: '2. 日历会议邀请与原位审阅',
    titleEn: '2. Schedule Meeting & In-Place Review',
    subtitleZh: '对外发送会议邀请触发原位倒计时审阅或风控确认卡，点击、按 Tab 或语音即可放行。',
    subtitleEn: 'External invites trigger an in-place pacing ring or confirmation card — click, press Tab, or say allow.',
  },
  {
    id: 3,
    titleZh: '3. 播客音轨剪辑与柔性让权',
    titleEn: '3. Podcast Timeline Trim & Soft-Yield',
    subtitleZh: '拖拽入点/出点裁剪静音片段，感受虚拟光标平滑轨迹与柔性让权（你一动鼠标即自动暂停）。',
    subtitleEn: 'Trim intro/outro silence on an interactive timeline with smooth AI cursor trajectory and soft-yield.',
  },
  {
    id: 4,
    titleZh: '4. 重复文件清理与折纸回执',
    titleEn: '4. Duplicate Cleanup & Origami Receipt',
    subtitleZh: '安全清理重复副本，核验完成回执卡片、操作明细与一键撤销入口。',
    subtitleEn: 'Safely remove duplicate copies and inspect the completion receipt with step details and undo.',
  },
]

export default function CompanionOnboardingModal({
  open,
  isZh,
  completedPreviously,
  onClose,
  onComplete,
}: CompanionOnboardingModalProps) {
  const [step, setStep] = useState(1)
  const [escCount, setEscCount] = useState(0)
  const lastEscAt = useRef(0)
  const [step1Done, setStep1Done] = useState(false)

  const [merchant, setMerchant] = useState('')
  const [amount, setAmount] = useState('')
  const [category, setCategory] = useState('')
  const [step2Done, setStep2Done] = useState(false)

  const [inviteApproved, setInviteApproved] = useState(false)
  const [trimStartSec, setTrimStartSec] = useState(12)
  const [trimEndSec, setTrimEndSec] = useState(48)
  const [trimDone, setTrimDone] = useState(false)
  const [duplicateIds, setDuplicateIds] = useState<string[]>(['report-final.pdf', 'report-final (1).pdf', 'report-final (2).pdf'])
  const [step4Done, setStep4Done] = useState(false)
  const [liveIslandStatus, setLiveIslandStatus] = useState<'idle' | 'opened' | 'active'>('idle')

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
        if (step === 2) setInviteApproved(true)
        if (step === 3) setTrimDone(true)
        if (step === 4) setStep4Done(true)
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
      } catch { /* sandbox fallback */ }
    }
    const onLivePracticeEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ step?: number; status?: string; mode?: string }>).detail
      setLiveIslandStatus('active')
      const target = detail?.step ?? step
      if (target === 1) {
        setMerchant(isZh ? '星巴克臻选咖啡' : 'Blue Bottle Coffee')
        setAmount('68.00')
        setCategory(isZh ? '差旅餐饮' : 'Travel Meals')
        setStep1Done(true)
        setStep2Done(true)
      } else if (target === 2) {
        setInviteApproved(true)
      } else if (target === 3) {
        setTrimStartSec(8)
        setTrimEndSec(52)
        setTrimDone(true)
      } else if (target === 4) {
        setDuplicateIds(['report-final.pdf'])
        setStep4Done(true)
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
    const timer = window.setInterval(() => void pollControlState(), 1500)
    return () => {
      stopped = true
      window.clearInterval(timer)
      if (typeof unsubControl === 'function') unsubControl()
      window.removeEventListener('klaus:companion-practice-event', onLivePracticeEvent)
    }
  }, [open, step, isZh])

  useEffect(() => {
    if (!open || step !== 1) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      const now = performance.now()
      if (lastEscAt.current > 0 && now - lastEscAt.current <= 800) {
        setEscCount(2)
        setStep1Done(true)
        lastEscAt.current = 0
      } else {
        setEscCount(1)
        lastEscAt.current = now
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, step])

  const currentMeta = PRACTICE_STEPS[step - 1] ?? PRACTICE_STEPS[0]!
  const canProceed =
    (step === 1 && (step1Done || step2Done))
    || (step === 2 && inviteApproved)
    || (step === 3 && trimDone)
    || (step === 4 && step4Done)

  const handleSimulateBatchFill = () => {
    setMerchant(isZh ? '星巴克臻选咖啡' : 'Blue Bottle Coffee')
    setAmount('68.00')
    setCategory(isZh ? '差旅餐饮' : 'Travel Meals')
    setStep2Done(true)
  }

  const handleCleanDuplicates = () => {
    setDuplicateIds(['report-final.pdf'])
    setStep4Done(true)
  }

  const handleFinish = () => {
    onComplete()
    onClose()
  }

  if (!open) return null

  return (
    <StorageDialog
      onClose={onClose}
      title={isZh ? '屏幕协作 4 步交互式新手练习' : 'Screen Companion 4-Step Interactive Practice'}
    >
      <div
        data-companion-onboarding-modal="true"
        data-step={String(step)}
        style={{ display: 'flex', flexDirection: 'column', gap: 14, minWidth: 440, maxWidth: 540 }}
      >
        <div style={{ display: 'flex', gap: 6 }}>
          {PRACTICE_STEPS.map(item => {
            const active = item.id === step
            const done =
              (item.id === 1 && (step1Done || step2Done))
              || (item.id === 2 && inviteApproved)
              || (item.id === 3 && trimDone)
              || (item.id === 4 && step4Done)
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
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 10,
            borderRadius: 12,
            border: '1px solid rgba(148,163,184,0.22)',
            background: 'rgba(15,23,42,0.04)',
          }}
        >
          <img
            src={
              step === 1
                ? 'companion-onboarding/welcome-island-demo.svg'
                : step === 3
                  ? 'companion-onboarding/soft-yield-timeline.svg'
                  : 'companion-onboarding/emergency-stop-keys.svg'
            }
            alt={isZh ? currentMeta.titleZh : currentMeta.titleEn}
            style={{ width: '100%', height: 'auto', display: 'block', borderRadius: 10 }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, opacity: 0.78, gap: 8 }}>
            <span>
              {step === 1
                ? (isZh ? '顶部液态玻璃灵动岛 · 语音/文字双通道与独立虚拟光标' : 'Top Liquid-Glass Island · Voice/Text & Smooth AI Cursor')
                : step === 3
                  ? (isZh ? '柔性让权时序：用户接手 → 立即暂停 → 静默期满后刷新尾帧继续' : 'Soft-Yield Timeline: Human Input → Pause → Fresh Frame Resume')
                  : (isZh ? '按住 ⌥+Space 对讲 / 双击展开 · ⌘⇧. 或双击 Esc 随时急停' : 'Hold ⌥+Space PTT / Double-Tap · ⌘⇧. or Esc ×2 Emergency Stop')}
            </span>
            <StorageButton
              data-open-live-island="true"
              onClick={async () => {
                try {
                  const w = window as unknown as {
                    klaus?: { settings?: { computerUse?: { openCompanion?: () => Promise<unknown> } } }
                    settingsApi?: { computerUse?: { openCompanion?: () => Promise<unknown> } }
                  }
                  const openFn = w.klaus?.settings?.computerUse?.openCompanion ?? w.settingsApi?.computerUse?.openCompanion
                  if (typeof openFn === 'function') {
                    await openFn()
                    setLiveIslandStatus('opened')
                  }
                } catch { /* sandbox preview */ }
              }}
            >
              {liveIslandStatus === 'active'
                ? (isZh ? '● 灵动岛协作中' : '● Island Active')
                : liveIslandStatus === 'opened'
                  ? (isZh ? '已唤出灵动岛' : 'Island Opened')
                  : (isZh ? '唤出灵动岛试练' : 'Open Live Island')}
            </StorageButton>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <strong style={{ fontSize: 14 }}>{isZh ? currentMeta.titleZh : currentMeta.titleEn}</strong>
          <p style={{ margin: 0, fontSize: 12.5, opacity: 0.78 }}>
            {isZh ? currentMeta.subtitleZh : currentMeta.subtitleEn}
          </p>
        </div>

        {step === 1 && (
          <div
            data-onboarding-step="1"
            data-sandbox-exercise="expenseForm"
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid rgba(148,163,184,0.25)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <label style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <span>{isZh ? '商户名称' : 'Merchant'}</span>
              <input value={merchant} onChange={e => setMerchant(e.target.value)} placeholder={isZh ? '等待批量填充…' : 'Awaiting batch fill…'} />
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <label style={{ fontSize: 12, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>{isZh ? '金额 (¥)' : 'Amount'}</span>
                <input value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" />
              </label>
              <label style={{ fontSize: 12, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>{isZh ? '费用分类' : 'Category'}</span>
                <input value={category} onChange={e => setCategory(e.target.value)} placeholder={isZh ? '分类' : 'Category'} />
              </label>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 4 }}>
              <span style={{ fontSize: 12, opacity: 0.78 }}>
                {step2Done
                  ? (isZh ? '✓ 单次批量填完 3 项（双击 Esc 演练：' + escCount + '/2）' : '✓ 3 fields filled in 1 batch (Double-Esc ' + escCount + '/2)')
                  : (isZh ? '点击演示单批填表，或按两次 Esc 演练急停' : 'Run single-batch fill or press Esc twice to drill stop')}
              </span>
              <StorageButton onClick={() => { handleSimulateBatchFill(); setStep1Done(true) }}>
                {isZh ? '运行单批填表' : 'Run Batch Fill'}
              </StorageButton>
            </div>
          </div>
        )}

        {step === 2 && (
          <div
            data-onboarding-step="2"
            data-sandbox-exercise="scheduleMeeting"
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid rgba(245,158,11,0.35)',
              background: 'rgba(245,158,11,0.07)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {isZh ? '待发送会议邀请：产品周会（明天 10:00 · 4 位参会人）' : 'Pending Invite: Product Weekly (Tomorrow 10:00 · 4 attendees)'}
            </div>
            <div style={{ fontSize: 12, opacity: 0.8 }}>
              {isZh
                ? '风险门控：外部邮件/日程发送前自动弹出原位倒计时审阅环或确认卡，点击 / Tab / 语音放行。'
                : 'Risk Gate: External sends pause for an in-place pacing ring or confirmation card (Click / Tab / Voice).'}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <StorageButton onClick={() => setInviteApproved(true)} disabled={inviteApproved}>
                {inviteApproved
                  ? (isZh ? '✓ 已放行发送' : '✓ Approved & Sent')
                  : (isZh ? '放行此操作 (Tab / 点击)' : 'Approve Action (Tab / Click)')}
              </StorageButton>
            </div>
          </div>
        )}

        {step === 3 && (
          <div
            data-onboarding-step="3"
            data-sandbox-exercise="podcastTrim"
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid rgba(14,165,233,0.35)',
              background: 'rgba(14,165,233,0.06)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {isZh ? `播客音轨剪辑：00:${String(trimStartSec).padStart(2, '0')} — 00:${String(trimEndSec).padStart(2, '0')}（总长 60 秒）` : `Podcast Audio Track: 00:${String(trimStartSec).padStart(2, '0')} — 00:${String(trimEndSec).padStart(2, '0')} (60s)`}
            </div>
            <div style={{ position: 'relative', height: 34, borderRadius: 8, background: 'rgba(15,23,42,0.12)', overflow: 'hidden', display: 'flex', alignItems: 'center', gap: 2, padding: '0 6px' }}>
              {Array.from({ length: 30 }).map((_, idx) => {
                const sec = idx * 2
                const inRange = sec >= trimStartSec && sec <= trimEndSec
                const h = 8 + ((idx * 17) % 18)
                return <span key={idx} style={{ flex: 1, height: h, borderRadius: 2, background: inRange ? '#0ea5e9' : 'rgba(148,163,184,0.45)' }} />
              })}
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 12 }}>
              <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>{isZh ? '入点' : 'In'}</span>
                <input type="range" min={0} max={28} value={trimStartSec} onChange={e => { setTrimStartSec(Number(e.target.value)); setTrimDone(true) }} />
              </label>
              <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }}>
                <span>{isZh ? '出点' : 'Out'}</span>
                <input type="range" min={32} max={60} value={trimEndSec} onChange={e => { setTrimEndSec(Number(e.target.value)); setTrimDone(true) }} />
              </label>
              <StorageButton onClick={() => { setTrimStartSec(8); setTrimEndSec(52); setTrimDone(true) }}>
                {trimDone ? (isZh ? '✓ 已裁剪静音' : '✓ Trimmed') : (isZh ? '自动裁剪静音' : 'Auto-Trim Silence')}
              </StorageButton>
            </div>
          </div>
        )}

        {step === 4 && (
          <div
            data-onboarding-step="4"
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid rgba(148,163,184,0.25)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>
              {isZh ? '沙盒文件列表（发现 2 个重复副本）' : 'Sandbox Files (2 duplicate copies detected)'}
            </div>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5 }}>
              {duplicateIds.map(name => (
                <li key={name}>{name}</li>
              ))}
            </ul>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 12, opacity: 0.78 }}>
                {step4Done
                  ? (isZh ? '✓ 已保留主文件并归档回执（支持随时撤销）' : '✓ Cleaned duplicates & recorded receipt (undo ready)')
                  : (isZh ? '点击安全清理重复副本' : 'Clean duplicate copies safely')}
              </span>
              <StorageButton onClick={handleCleanDuplicates} disabled={step4Done}>
                {step4Done ? (isZh ? '已完成' : 'Done') : (isZh ? '清理 2 个副本' : 'Clean 2 Duplicates')}
              </StorageButton>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 6 }}>
          <span style={{ fontSize: 11.5, opacity: 0.65 }}>
            {completedPreviously
              ? (isZh ? '已完成过新手练习，可随时复练' : 'Previously completed — replay anytime')
              : (isZh ? `进度 ${step} / 4` : `Progress ${step} / 4`)}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            {step > 1 && (
              <StorageButton onClick={() => setStep(s => Math.max(1, s - 1))}>
                {isZh ? '上一步' : 'Back'}
              </StorageButton>
            )}
            {step < 4 ? (
              <StorageButton onClick={() => setStep(s => Math.min(4, s + 1))} disabled={!canProceed}>
                {isZh ? '下一步' : 'Next'}
              </StorageButton>
            ) : (
              <StorageButton onClick={handleFinish} disabled={!canProceed}>
                {isZh ? '完成练习' : 'Finish Practice'}
              </StorageButton>
            )}
          </div>
        </div>
      </div>
    </StorageDialog>
  )
}
