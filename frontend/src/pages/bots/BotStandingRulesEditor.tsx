import { useState } from 'react'
import '../../i18n/bot-standing-rules-messages'
import { DropdownSelect, type DropdownSelectItem } from '../../components/DropdownSelect'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import {
  BOT_STANDING_RULE_CATEGORIES,
  BOT_STANDING_RULE_LIMITS,
  areBotStandingRulesEqual,
  createDefaultBotStandingRules,
  inferCustomStandingRuleCategory,
  isBotStandingRuleCategory,
  materializeBotStandingRules,
  type BotAutonomy,
  type BotStandingRule,
  type BotStandingRuleCategory,
  type BotStandingRuleDecision,
  type BotStandingRulesConfig,
} from '../../../../shared/bots'
import { FieldInfoButton } from './FieldInfoButton'
import styles from './BotStandingRulesEditor.module.css'

export interface BotStandingRulesEditorProps {
  idPrefix: string
  autonomy: BotAutonomy
  value?: BotStandingRulesConfig | null
  disabled?: boolean
  onChange: (next: BotStandingRulesConfig | null) => void
}

const TIERS: readonly BotStandingRuleDecision[] = ['act', 'ask', 'handoff']

function categoryTitleKey(category: BotStandingRuleCategory): string {
  return `bots_rules_cat_${category}`
}

function categoryDescKey(category: BotStandingRuleCategory): string {
  return `bots_rules_cat_${category}_desc`
}

export function BotStandingRulesEditor({
  idPrefix,
  autonomy,
  value,
  disabled = false,
  onChange,
}: BotStandingRulesEditorProps) {
  const t = useT()
  const materialized = materializeBotStandingRules(value, autonomy)
  const baseline = createDefaultBotStandingRules(autonomy)
  const isCustomized = Boolean(value) && !areBotStandingRulesEqual(materialized, baseline, autonomy)

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState('')
  const [addingCustom, setAddingCustom] = useState(false)
  const [customLabel, setCustomLabel] = useState('')
  const [customNote, setCustomNote] = useState('')
  const [customDecision, setCustomDecision] = useState<BotStandingRuleDecision>('ask')
  const [customScope, setCustomScope] = useState<string>('auto')

  const customRuleCount = materialized.rules.filter(r => r.category === 'custom').length
  const canAddMoreCustom = customRuleCount < BOT_STANDING_RULE_LIMITS.maxCustomRules

  const commitRules = (nextRules: BotStandingRule[]) => {
    const candidate: BotStandingRulesConfig = { rules: nextRules }
    onChange(candidate)
  }

  const updateRule = (ruleId: string, patch: Partial<BotStandingRule>) => {
    const nextRules = materialized.rules.map(rule =>
      rule.id === ruleId ? { ...rule, ...patch } : rule,
    )
    commitRules(nextRules)
  }

  const removeCustomRule = (ruleId: string) => {
    if (editingNoteId === ruleId) {
      setEditingNoteId(null)
      setNoteDraft('')
    }
    commitRules(materialized.rules.filter(rule => rule.id !== ruleId))
  }

  const openNoteEditor = (rule: BotStandingRule) => {
    if (disabled) return
    if (editingNoteId === rule.id) {
      commitRuleNote(rule.id)
      return
    }
    setEditingNoteId(rule.id)
    setNoteDraft(rule.note ?? '')
  }

  const commitRuleNote = (ruleId: string) => {
    const cleaned = noteDraft.trim().slice(0, BOT_STANDING_RULE_LIMITS.maxNoteChars)
    const nextRules = materialized.rules.map(rule => {
      if (rule.id !== ruleId) return rule
      const copy: BotStandingRule = { ...rule }
      if (cleaned) copy.note = cleaned
      else delete copy.note
      return copy
    })
    setEditingNoteId(null)
    setNoteDraft('')
    commitRules(nextRules)
  }

  const handleConfirmAddCustom = () => {
    const trimmedLabel = customLabel.trim().slice(0, BOT_STANDING_RULE_LIMITS.maxLabelChars)
    if (!trimmedLabel) return
    const trimmedNote = customNote.trim().slice(0, BOT_STANDING_RULE_LIMITS.maxNoteChars)
    const enforcesCategory: BotStandingRuleCategory | null =
      customScope === 'none'
        ? null
        : isBotStandingRuleCategory(customScope)
          ? customScope
          : inferCustomStandingRuleCategory(trimmedLabel, trimmedNote)

    const id = `custom-${Date.now().toString(36)}-${(customRuleCount + 1).toString(36)}`
    const created: BotStandingRule = {
      id,
      category: 'custom',
      enabled: true,
      decision: customDecision,
      label: trimmedLabel,
      ...(trimmedNote ? { note: trimmedNote } : {}),
      ...(enforcesCategory ? { enforcesCategory } : {}),
    }
    commitRules([...materialized.rules, created])
    setCustomLabel('')
    setCustomNote('')
    setCustomDecision('ask')
    setCustomScope('auto')
    setAddingCustom(false)
  }

  const scopeOptions: DropdownSelectItem[] = [
    { value: 'auto', label: t('bots_rules_add_scope_auto') },
    ...BOT_STANDING_RULE_CATEGORIES.map(cat => ({
      value: cat,
      label: t(categoryTitleKey(cat)),
    })),
    { value: 'none', label: t('bots_rules_add_scope_prompt_only') },
  ]

  const tierLabel = (tier: BotStandingRuleDecision): string => {
    if (tier === 'act') return t('bots_rules_tier_act_short')
    if (tier === 'ask') return t('bots_rules_tier_ask_short')
    return t('bots_rules_tier_handoff_short')
  }

  const ruleDisplayName = (rule: BotStandingRule): string => {
    if (rule.category === 'custom') return rule.label?.trim() || rule.id
    return rule.label?.trim() || t(categoryTitleKey(rule.category))
  }

  const ruleScopeText = (rule: BotStandingRule): string => {
    if (rule.category !== 'custom') {
      return t(categoryDescKey(rule.category))
    }
    if (rule.enforcesCategory && isBotStandingRuleCategory(rule.enforcesCategory)) {
      return t(categoryTitleKey(rule.enforcesCategory))
    }
    return t('bots_rules_add_scope_prompt_only')
  }

  return (
    <div className={styles.container} data-bot-standing-rules={idPrefix}>
      <div className={styles.headerRow}>
        <div className={styles.labelWithInfo}>
          <span className={styles.label}>{t('bots_rules_label')}</span>
          <FieldInfoButton
            label={t('bots_rules_label')}
            infoKey={`${idPrefix}-standing-rules-info`}
            items={[
              { title: t('bots_rules_tier_act_title'), body: t('bots_rules_tier_act_desc') },
              { title: t('bots_rules_tier_ask_title'), body: t('bots_rules_tier_ask_desc') },
              { title: t('bots_rules_tier_handoff_title'), body: t('bots_rules_tier_handoff_desc') },
              { title: t('bots_rules_safety_floor_title'), body: t('bots_rules_safety_floor_desc') },
            ]}
          />
        </div>
        {isCustomized && (
          <button
            type="button"
            className={styles.resetBtn}
            disabled={disabled}
            data-bot-standing-rules-reset="true"
            onClick={() => {
              setEditingNoteId(null)
              setNoteDraft('')
              onChange(null)
            }}
          >
            {t('bots_rules_reset')}
          </button>
        )}
      </div>

      <div className={styles.rulesCard}>
        {materialized.rules.map(rule => {
          const displayTitle = ruleDisplayName(rule)
          const isEditingThisNote = editingNoteId === rule.id
          return (
            <div
              key={rule.id}
              data-standing-rule-id={rule.id}
              data-standing-rule-category={rule.category}
              data-standing-rule-decision={rule.decision}
              data-standing-rule-enabled={rule.enabled ? 'true' : 'false'}
              className={`${styles.ruleRow}${!rule.enabled ? ` ${styles.ruleRowDisabled}` : ''}`}
            >
              <div className={styles.ruleTop}>
                <div className={styles.ruleLead}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={rule.enabled}
                    aria-label={t('bots_rules_toggle_rule_aria').replace('{rule}', displayTitle)}
                    disabled={disabled}
                    data-standing-rule-toggle={rule.id}
                    className={`${styles.toggleSwitch}${rule.enabled ? ` ${styles.toggleSwitchOn}` : ''}`}
                    onClick={() => updateRule(rule.id, { enabled: !rule.enabled })}
                  >
                    <span className={styles.toggleThumb} />
                  </button>
                  <div className={styles.ruleTextCol}>
                    <div className={styles.ruleTitleLine}>
                      <span className={styles.ruleTitle}>{displayTitle}</span>
                      {!rule.enabled && (
                        <span className={styles.disabledBadge}>{t('bots_rules_disabled_badge')}</span>
                      )}
                    </div>
                    <span className={styles.ruleScopeHint}>{ruleScopeText(rule)}</span>
                  </div>
                </div>

                <div className={styles.ruleActions}>
                  <button
                    type="button"
                    aria-label={t('bots_rules_note_btn_aria').replace('{rule}', displayTitle)}
                    aria-pressed={isEditingThisNote || Boolean(rule.note)}
                    disabled={disabled}
                    data-standing-rule-note-btn={rule.id}
                    className={`${styles.iconBtn}${isEditingThisNote || rule.note ? ` ${styles.iconBtnActive}` : ''}`}
                    onClick={() => openNoteEditor(rule)}
                  >
                    <Icon name="edit" size={12} />
                  </button>
                  {rule.category === 'custom' && (
                    <button
                      type="button"
                      aria-label={t('bots_rules_delete_custom_aria').replace('{rule}', displayTitle)}
                      disabled={disabled}
                      data-standing-rule-delete={rule.id}
                      className={styles.iconBtn}
                      onClick={() => removeCustomRule(rule.id)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </div>
              </div>

              <div
                role="radiogroup"
                aria-label={t('bots_rules_tier_group_aria').replace('{rule}', displayTitle)}
                className={`${styles.tierControl}${!rule.enabled ? ` ${styles.tierControlDisabled}` : ''}`}
              >
                {TIERS.map(tier => {
                  const active = rule.decision === tier
                  const tierVariantCls =
                    tier === 'ask'
                      ? ` ${styles.tierBtnAsk}`
                      : tier === 'handoff'
                        ? ` ${styles.tierBtnHandoff}`
                        : ''
                  return (
                    <button
                      key={tier}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={disabled || !rule.enabled}
                      data-standing-rule-tier={`${rule.id}:${tier}`}
                      className={`${styles.tierBtn}${tierVariantCls}${active ? ` ${styles.tierBtnActive}` : ''}`}
                      onClick={() => {
                        if (rule.decision === tier) return
                        updateRule(rule.id, { decision: tier })
                      }}
                    >
                      {tierLabel(tier)}
                    </button>
                  )
                })}
              </div>

              {isEditingThisNote ? (
                <div className={styles.noteEditRow}>
                  <input
                    type="text"
                    className={styles.textInput}
                    value={noteDraft}
                    maxLength={BOT_STANDING_RULE_LIMITS.maxNoteChars}
                    placeholder={t('bots_rules_note_placeholder')}
                    data-standing-rule-note-input={rule.id}
                    onChange={e => setNoteDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        commitRuleNote(rule.id)
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        setEditingNoteId(null)
                        setNoteDraft('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={styles.smallBtn}
                    data-standing-rule-note-save={rule.id}
                    onClick={() => commitRuleNote(rule.id)}
                  >
                    {t('bots_rules_note_done')}
                  </button>
                </div>
              ) : rule.note ? (
                <div
                  className={styles.notePreview}
                  data-standing-rule-note-preview={rule.id}
                  onClick={() => openNoteEditor(rule)}
                >
                  {rule.note}
                </div>
              ) : null}
            </div>
          )
        })}

        {addingCustom && (
          <div className={styles.addComposer} data-standing-rule-add-form="true">
            <input
              type="text"
              className={styles.textInput}
              value={customLabel}
              maxLength={BOT_STANDING_RULE_LIMITS.maxLabelChars}
              placeholder={t('bots_rules_add_label_placeholder')}
              data-standing-rule-custom-label="true"
              onChange={e => setCustomLabel(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && customLabel.trim()) {
                  e.preventDefault()
                  handleConfirmAddCustom()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setAddingCustom(false)
                }
              }}
            />
            <div
              role="radiogroup"
              aria-label={t('bots_rules_label')}
              className={styles.tierControl}
            >
              {TIERS.map(tier => {
                const active = customDecision === tier
                const tierVariantCls =
                  tier === 'ask'
                    ? ` ${styles.tierBtnAsk}`
                    : tier === 'handoff'
                      ? ` ${styles.tierBtnHandoff}`
                      : ''
                return (
                  <button
                    key={tier}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-standing-rule-custom-tier={tier}
                    className={`${styles.tierBtn}${tierVariantCls}${active ? ` ${styles.tierBtnActive}` : ''}`}
                    onClick={() => setCustomDecision(tier)}
                  >
                    {tierLabel(tier)}
                  </button>
                )
              })}
            </div>
            <DropdownSelect
              id={`${idPrefix}-custom-rule-scope`}
              ariaLabel={t('bots_rules_add_scope_label')}
              value={customScope}
              items={scopeOptions}
              block
              size="xs"
              onChange={setCustomScope}
            />
            <input
              type="text"
              className={styles.textInput}
              value={customNote}
              maxLength={BOT_STANDING_RULE_LIMITS.maxNoteChars}
              placeholder={t('bots_rules_note_placeholder')}
              data-standing-rule-custom-note="true"
              onChange={e => setCustomNote(e.target.value)}
            />
            <div className={styles.addComposerActions}>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={() => {
                  setAddingCustom(false)
                  setCustomLabel('')
                  setCustomNote('')
                }}
              >
                {t('bots_rules_add_cancel')}
              </button>
              <button
                type="button"
                className={`${styles.smallBtn} ${styles.smallBtnPrimary}`}
                disabled={!customLabel.trim()}
                data-standing-rule-custom-submit="true"
                onClick={handleConfirmAddCustom}
              >
                {t('bots_rules_add_confirm')}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className={styles.footerRow}>
        {canAddMoreCustom && !addingCustom && (
          <button
            type="button"
            className={styles.addTriggerBtn}
            disabled={disabled}
            data-standing-rule-add-btn="true"
            onClick={() => setAddingCustom(true)}
          >
            <Icon name="plus" size={11} />
            <span>{t('bots_rules_add_btn')}</span>
          </button>
        )}
        <span className={styles.floorFootnote}>{t('bots_rules_floor_footnote')}</span>
      </div>
    </div>
  )
}
