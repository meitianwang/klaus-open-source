import { useRef, type KeyboardEvent } from 'react'
import { useT } from '../../i18n'
import type { SkillInvocationMode } from './localize'
import styles from './skills.module.css'

const MODE_OPTIONS: Array<{ value: SkillInvocationMode; labelKey: string }> = [
  { value: 'auto', labelKey: 'skills_mode_auto' },
  { value: 'manual', labelKey: 'skills_mode_manual' },
  { value: 'off', labelKey: 'skills_mode_off' },
]

interface SkillModeControlProps {
  skillName: string
  mode: SkillInvocationMode
  disabled?: boolean
  size?: 'row' | 'modal'
  dataAttr?: string
  onChange: (mode: SkillInvocationMode) => void
}

export function SkillModeControl({
  skillName,
  mode,
  disabled = false,
  size = 'row',
  dataAttr,
  onChange,
}: SkillModeControlProps) {
  const t = useT()
  const groupRef = useRef<HTMLDivElement>(null)

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return
    let nextIndex = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % MODE_OPTIONS.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + MODE_OPTIONS.length) % MODE_OPTIONS.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = MODE_OPTIONS.length - 1
    } else {
      return
    }
    event.preventDefault()
    const target = MODE_OPTIONS[nextIndex]!
    const buttons = groupRef.current?.querySelectorAll<HTMLButtonElement>('button[role="radio"]')
    buttons?.[nextIndex]?.focus()
    if (target.value !== mode) onChange(target.value)
  }

  return (
    <div
      ref={groupRef}
      className={`${styles['sk-mode-group']}${size === 'modal' ? ` ${styles['sk-mode-group-modal']}` : ''}`}
      role="radiogroup"
      aria-label={`${skillName}: ${t('skills_mode_label')}`}
      data-skill-mode-control={mode}
      {...(dataAttr ? { [dataAttr]: '' } : {})}
    >
      {MODE_OPTIONS.map((option, index) => {
        const active = option.value === mode
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            disabled={disabled}
            data-skill-mode-option={option.value}
            className={`${styles['sk-mode-btn']}${active ? ` ${styles['sk-mode-btn-active']}` : ''}`}
            data-mode={option.value}
            onClick={() => { if (!disabled && option.value !== mode) onChange(option.value) }}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            <span className={styles['sk-mode-dot']} aria-hidden="true" />
            <span>{t(option.labelKey)}</span>
          </button>
        )
      })}
    </div>
  )
}
