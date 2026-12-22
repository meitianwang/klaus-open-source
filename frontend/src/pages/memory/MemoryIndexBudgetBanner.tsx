import type { MemoryIndexBudget } from '../../../../contracts/memory-index-budget'
import { useT } from '../../i18n'
import { formatMemoryIndexBudgetMetrics } from '../../i18n/memory-index-budget-messages'
import styles from './memory-index-budget-banner.module.css'

export interface MemoryIndexBudgetBannerProps {
  budget: MemoryIndexBudget | null | undefined
  scopeLabel?: string
  variant?: 'document' | 'overview' | 'compact'
  onOpenFile?: () => void
}

export function MemoryIndexBudgetBanner({
  budget,
  scopeLabel,
  variant = 'document',
  onOpenFile,
}: MemoryIndexBudgetBannerProps) {
  const t = useT()
  if (!budget || !budget.exceeded) return null

  const variantClass = variant === 'overview'
    ? styles.bannerOverview
    : variant === 'compact'
    ? styles.bannerCompact
    : styles.bannerDocument
  const titleText = scopeLabel
    ? t('memory_index_budget_named_title').replace('{scope}', scopeLabel)
    : t('memory_index_budget_title')
  const metricsText = formatMemoryIndexBudgetMetrics(budget, t)

  return (
    <div
      className={`${styles.banner} ${variantClass}`}
      role="status"
      data-memory-index-warning="true"
      data-line-exceeded={budget.lineExceeded ? 'true' : 'false'}
      data-byte-exceeded={budget.byteExceeded ? 'true' : 'false'}
    >
      <span className={styles.icon} aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none">
          <path
            d="M7.13 2.5a1 1 0 0 1 1.74 0l5.39 9.5A1 1 0 0 1 13.39 13.5H2.61a1 1 0 0 1-.87-1.5l5.39-9.5Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path d="M8 6.1v3.35" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
          <circle cx="8" cy="11.4" r="0.7" fill="currentColor" />
        </svg>
      </span>
      <div className={styles.content}>
        <div className={styles.head}>
          <div className={styles.titleRow}>
            <span className={styles.title}>{titleText}</span>
            <span className={styles.metricsPill} data-memory-index-metrics="true">{metricsText}</span>
          </div>
          {onOpenFile ? (
            <button
              type="button"
              className={styles.actionBtn}
              data-memory-index-open="true"
              onClick={onOpenFile}
            >
              {t('memory_index_budget_open_file')}
            </button>
          ) : null}
        </div>
        <p className={styles.body}>{t('memory_index_budget_body')}</p>
      </div>
    </div>
  )
}
