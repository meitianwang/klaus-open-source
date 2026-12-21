import {
  DEFAULT_BOT_NOTIFICATION_POLICY,
  normalizeBotNotificationPolicy,
  type BotNotificationPolicy,
} from '../../../../shared/bots'
import { useT } from '../../i18n'
import { ensureBotNotificationPolicyMessages } from '../../i18n/bot-notification-policy-messages'
import styles from './bots.module.css'
import { FieldInfoButton } from './FieldInfoButton'

ensureBotNotificationPolicyMessages()

export interface BotNotificationPolicySectionProps {
  value?: BotNotificationPolicy | null
  onChange: (next: BotNotificationPolicy) => void
  infoKey: string
  disabled?: boolean
}

const OPTIONS: ReadonlyArray<{
  value: BotNotificationPolicy
  shortKey: string
  titleKey: string
  descKey: string
}> = [
  {
    value: 'urgent_only',
    shortKey: 'bots_notify_policy_urgent_only',
    titleKey: 'bots_notify_policy_urgent_only_title',
    descKey: 'bots_notify_policy_urgent_only_desc',
  },
  {
    value: 'all',
    shortKey: 'bots_notify_policy_all',
    titleKey: 'bots_notify_policy_all_title',
    descKey: 'bots_notify_policy_all_desc',
  },
  {
    value: 'desktop_only',
    shortKey: 'bots_notify_policy_desktop_only',
    titleKey: 'bots_notify_policy_desktop_only_title',
    descKey: 'bots_notify_policy_desktop_only_desc',
  },
]

export function BotNotificationPolicySection({
  value,
  onChange,
  infoKey,
  disabled = false,
}: BotNotificationPolicySectionProps) {
  ensureBotNotificationPolicyMessages()
  const t = useT()
  const current = normalizeBotNotificationPolicy(value ?? DEFAULT_BOT_NOTIFICATION_POLICY)
  const label = t('bots_notify_policy_label')

  return (
    <div className={styles.field} data-bot-notification-policy-field="true">
      <div className={styles.labelWithInfo}>
        <span className={styles.label}>{label}</span>
        <FieldInfoButton
          label={label}
          infoKey={infoKey}
          items={OPTIONS.map(opt => ({
            title: t(opt.titleKey),
            body: t(opt.descKey),
          }))}
        />
      </div>
      <div
        className={`${styles.segmentedControl} ${styles.segmentedControlThree}`}
        role="radiogroup"
        aria-label={label}
        data-bot-notification-policy={current}
      >
        {OPTIONS.map(opt => {
          const active = current === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              disabled={disabled}
              aria-checked={active}
              data-bot-notification-policy-option={opt.value}
              className={`${styles.segmentBtn}${active ? ` ${styles.segmentBtnActive}` : ''}`}
              onClick={() => {
                if (disabled || active) return
                onChange(opt.value)
              }}
            >
              {t(opt.shortKey)}
            </button>
          )
        })}
      </div>
    </div>
  )
}
