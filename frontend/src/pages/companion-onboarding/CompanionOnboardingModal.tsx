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
    titleZh: '1. 双击 Esc 急停演练',
    titleEn: '1. Double-Esc Emergency Stop Drill',
    subtitleZh: '在 0.8 秒内连续按下两次 Esc，立即体验零延迟急停并收回鼠标控制权。',
    subtitleEn: 'Press Esc twice within 0.8s to experience instant emergency stop and reclaim control.',
  },
  {
    id: 2,
    titleZh: '2. 报销单批量填表沙盒',
    titleEn: '2. Expense Report Batch Fill Sandbox',
    subtitleZh: '体验 Screen Companion 用单次批量动作填好商户、金额与分类并在提交前停住等待确认。',
    subtitleEn: 'Preview single-batch form filling (merchant, amount, category) that pauses before final submit.',
  },
  {
    id: 3,
    titleZh: '3. 日历会议邀请与原位审阅',
    titleEn: '3. Calendar Invite & In-Place Review',
    subtitleZh: '发送对外邀请属于高风险动作，确认原位倒计时审阅或点击放行后才会执行。',
    subtitleEn: 'Sending external invites is gated by an in-place confirmation review before execution.',
  },
  {
    id: 4,
    titleZh: '4. 重复文件清理与语音复盘',
    titleEn: '4. Duplicate Cleanup & Voice Recap',
    subtitleZh: '勾选需要保留的版本、清理冗余副本，并预览完成回执卡片与撤销入口。',
    subtitleEn: 'Select items to clean up safely and preview the compact completion receipt with undo.',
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
  const [duplicateIds, setDuplicateIds] = useState<string[]>(['report-final.pdf', 'report-final (1).pdf', 'report-final (2).pdf'])
  const [step4Done, setStep4Done] = useState(false)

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
    (step === 1 && step1Done)
    || (step === 2 && step2Done)
    || (step === 3 && inviteApproved)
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
              (item.id === 1 && step1Done)
              || (item.id === 2 && step2Done)
              || (item.id === 3 && inviteApproved)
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

        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <strong style={{ fontSize: 14 }}>{isZh ? currentMeta.titleZh : currentMeta.titleEn}</strong>
          <p style={{ margin: 0, fontSize: 12.5, opacity: 0.78 }}>
            {isZh ? currentMeta.subtitleZh : currentMeta.subtitleEn}
          </p>
        </div>

        {step === 1 && (
          <div
            data-onboarding-step="1"
            style={{
              padding: 16,
              borderRadius: 12,
              border: '1px solid rgba(148,163,184,0.25)',
              background: step1Done ? 'rgba(16,185,129,0.1)' : 'rgba(15,23,42,0.04)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              alignItems: 'center',
              textAlign: 'center',
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 600 }}>
              {step1Done
                ? (isZh ? '✓ 急停触发成功！控屏会立即冻结并归还焦点。' : '✓ Emergency stop triggered! Control halts immediately.')
                : (isZh ? `请快速按两次 Esc（已按 ${escCount}/2）` : `Press Esc twice quickly (${escCount}/2)`)}
            </div>
            {!step1Done && (
              <StorageButton onClick={() => { setEscCount(2); setStep1Done(true) }}>
                {isZh ? '点击模拟双击 Esc' : 'Simulate Double-Esc'}
              </StorageButton>
            )}
          </div>
        )}

        {step === 2 && (
          <div
            data-onboarding-step="2"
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
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              <span style={{ fontSize: 12, opacity: 0.75 }}>
                {step2Done
                  ? (isZh ? '✓ 1 次 batch_actions 填完 3 项，等待确认后再提交' : '✓ 3 fields filled in 1 batch_actions call; paused before submit')
                  : (isZh ? '点击下方演示单批连打效果' : 'Run the single-batch simulation below')}
              </span>
              <StorageButton onClick={handleSimulateBatchFill}>
                {isZh ? '运行单批填表' : 'Run Batch Fill'}
              </StorageButton>
            </div>
          </div>
        )}

        {step === 3 && (
          <div
            data-onboarding-step="3"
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
                ? '风险门控：外部邮件/日程发送前会自动弹出原位倒计时审阅环或审批卡。'
                : 'Risk Gate: External sends always pause for in-place review ring or approval card.'}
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
