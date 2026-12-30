import { PRIVACY_MODE_KEY } from '../../../shared/privacy-mode'
import { knownAntigravityErrorText } from '../app/antigravity-errors'
import { cursorErrorText } from '../app/cursor-errors'
import { tt as defaultTt } from '../app/i18n'
import { knownKiroAuthErrorText } from '../app/kiro-errors'
import { knownModelSourceErrorText } from '../app/model-source-errors'
import { registerOverlay, unregisterOverlay } from '../app/overlay-registry'
import { autoUpdateFloating, ensureFloatingRoot } from '../app/floating-position'
import { escapeHtml as defaultEscapeHtml } from '../app/ui-shared'
import { icon as klausIcon } from '../icons'
import { formatPrivacyAccountLabel } from './sidebar/privacy-mode'
import {
  createUsageSnapshotCache,
  driveUsageDashboardLoad,
  type UsageLoadReason,
} from './usage-popover-cache'

export type ExtraCreditUsage = {
  billing: 'extraCredits'
  enabled?: boolean
  monthlyLimit?: number
  usedCredits?: number
}

export type UsageRenderEnv = {
  tt?: (key: string) => string
  escapeHtml?: (text: string) => string
  formatTime?: (ms: number | undefined) => string
  windowLabel?: (win: { label?: string; id?: string; usedPercent?: number; qualifyWindow?: boolean }) => string
  language?: () => 'en' | 'zh'
}

function resolveLang(env?: UsageRenderEnv): 'en' | 'zh' {
  if (env?.language) return env.language()
  return (typeof window !== 'undefined' && window.currentLang === 'zh') ? 'zh' : 'en'
}

export function usageWindowLabel(
  win: { label?: string; id?: string; usedPercent?: number; qualifyWindow?: boolean },
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  if (win.label) {
    if (win.qualifyWindow && win.id && win.id !== 'window') {
      const windowKey = `usage_window_${win.id}`
      const windowLabel = translate(windowKey)
      if (windowLabel !== windowKey) return `${win.label} · ${windowLabel}`
    }
    return win.label
  }
  const key = `usage_window_${win.id}`
  const label = translate(key)
  if (label !== key) return label
  if ((win.id || '').startsWith('tokenplan_')) return translate('usage_window_plan_entitlement')
  return translate('usage_window_generic')
}

export function usageFormatTime(ms: number | undefined, env?: UsageRenderEnv) {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleString(resolveLang(env) === 'zh' ? 'zh-CN' : 'en-US', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    })
  } catch { return '' }
}

/** Localize a service window token such as `5h` into the label's own unit words. */
export function usageLocalizedDuration(token: string | undefined, env?: UsageRenderEnv) {
  const parsed = /^(\d+)([smhd])$/.exec(token || '')
  if (!parsed) return token || ''
  const zh = resolveLang(env) === 'zh'
  const units: Record<string, [string, string]> = { s: ['s', '秒'], m: ['m', '分钟'], h: ['h', '小时'], d: ['d', '天'] }
  const unit = units[parsed[2]!]!
  return zh ? `${parsed[1]} ${unit[1]}` : `${parsed[1]}${unit[0]}`
}

/** Countdown to a window reset, floored to whole minutes and capped at two units. */
export function usageFormatCountdown(ms: number | undefined, now = Date.now(), env?: UsageRenderEnv) {
  const translate = env?.tt ?? defaultTt
  if (ms === undefined || !Number.isFinite(ms)) return ''
  const total = Math.floor(Math.max(0, ms - now) / 60000)
  const days = Math.floor(total / 1440), hours = Math.floor((total % 1440) / 60), mins = total % 60
  const zh = resolveLang(env) === 'zh'
  const unit = (value: number, en: string, zhUnit: string) => zh ? `${value} ${zhUnit}` : `${value}${en}`
  const text = days > 0 && hours > 0 ? `${unit(days, 'd', '天')} ${unit(hours, 'h', '小时')}`
    : days > 0 ? unit(days, 'd', '天')
      : hours > 0 && mins > 0 ? `${unit(hours, 'h', '小时')} ${unit(mins, 'm', '分钟')}`
        : hours > 0 ? unit(hours, 'h', '小时')
          : mins > 0 ? unit(mins, 'm', '分钟') : ''
  if (!text) return translate('usage_resets_lt_minute')
  return translate('usage_resets_in').replace('{duration}', text)
}

/** Shared-pool windows name their window kind; anything else keeps its reported label. */
export function antigravityWindowLabel(
  win: { windowKind?: string; windowToken?: string; label?: string; id?: string; usedPercent?: number },
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  if (win.windowKind === 'weekly') return translate('usage_window_weekly_limit')
  if (win.windowKind === 'daily') return translate('usage_window_daily_limit')
  if (win.windowKind === 'duration') return translate('usage_window_duration_limit').replace('{duration}', usageLocalizedDuration(win.windowToken, env))
  return env?.windowLabel ? env.windowLabel(win) : usageWindowLabel(win, env)
}

export function renderUsageBarRow(
  label: string,
  valueText: string,
  usedPercent: number,
  options?: { fillClass?: string; labelSub?: string },
  env?: UsageRenderEnv,
) {
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const usedPct = Math.min(100, Math.max(0, Number(usedPercent) || 0))
  const remainingPct = 100 - usedPct
  const fillClass = options?.fillClass !== undefined ? options.fillClass : (usedPct >= 90 ? 'high' : '')
  const sub = options?.labelSub ? `<span class="usage-row-sub">${esc(options.labelSub)}</span>` : ''
  return `
    <div class="usage-row">
      <div class="usage-row-top">
        <span class="usage-row-label">${esc(label)}${sub}</span>
        <span class="usage-row-value">${esc(valueText)}</span>
      </div>
      <div class="usage-bar"><div class="usage-bar-fill${fillClass ? ` ${fillClass}` : ''}" style="width:${remainingPct}%"></div></div>
    </div>`
}

export function renderUsageWindows(
  data: { windows?: Array<{ usedPercent?: number; resetsAt?: number; label?: string; id?: string; qualifyWindow?: boolean; remaining?: number | string; disabled?: boolean; description?: string }> },
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const fmtTime = env?.formatTime ?? ((ms?: number) => usageFormatTime(ms, env))
  const getLabel = env?.windowLabel ?? ((w: { label?: string; id?: string; usedPercent?: number; qualifyWindow?: boolean }) => usageWindowLabel(w, env))
  const windows = Array.isArray(data.windows) ? data.windows : []
  if (!windows.length) return `<div class="usage-empty">${esc(translate('usage_no_windows'))}</div>`
  return windows.map((win) => {
    const usedPct = Math.min(100, Math.max(0, Number(win.usedPercent) || 0))
    const parts = [`${100 - Math.round(usedPct)}% ${translate('usage_remaining')}`]
    const reset = fmtTime(win.resetsAt)
    if (reset) parts.push(`${translate('usage_resets')} ${reset}`)
    return renderUsageBarRow(getLabel(win), parts.join(' · '), usedPct, undefined, env)
  }).join('')
}

export function renderUsageCredits(
  labelKey: string,
  credits: { used?: number; total?: number; remaining?: number; unit?: string; usedPercent?: number } | null | undefined,
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  if (!credits) return ''
  const total = typeof credits.total === 'number' && Number.isFinite(credits.total) && credits.total > 0 ? credits.total : undefined
  const reportedRemaining = typeof credits.remaining === 'number' && Number.isFinite(credits.remaining) && credits.remaining >= 0 ? credits.remaining : undefined
  const unit = credits.unit ? ` ${credits.unit}` : ''
  if (total === undefined) {
    if (reportedRemaining === undefined) return ''
    const fmtBalance = (n: number) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })
    const value = `${fmtBalance(reportedRemaining)}${unit} ${translate('usage_remaining')}`
    return `<div class="usage-row"><div class="usage-row-top"><span class="usage-row-label">${esc(translate(labelKey))}</span><span class="usage-row-value">${esc(value)}</span></div></div>`
  }
  const fmt = (n: number) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 })
  const remaining = reportedRemaining ?? Math.max(0, total - Number(credits.used ?? 0))
  const usedPct = Math.min(100, Math.max(0, typeof credits.usedPercent === 'number' && Number.isFinite(credits.usedPercent)
    ? credits.usedPercent
    : (total - remaining) / total * 100))
  const value = `${fmt(remaining)} / ${fmt(total)}${unit} · ${100 - Math.round(usedPct)}% ${translate('usage_remaining')}`
  return renderUsageBarRow(translate(labelKey), value, usedPct, undefined, env)
}

export function renderAntigravityUsageWindows(
  data: { windows?: Array<{ usedPercent?: number; remaining?: number | string; total?: number | string; used?: number | string; unit?: string; expiresAt?: number; resetsAt?: number; label?: string; id?: string; disabled?: boolean; unlimited?: boolean; description?: string; groupDescription?: string; groupLabel?: string; windowKind?: string; windowToken?: string; resetNotice?: boolean }> },
  showLimits = false,
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const fmtTime = env?.formatTime ?? ((ms?: number) => usageFormatTime(ms, env))
  const getLabel = env?.windowLabel ?? ((w: { label?: string; id?: string; usedPercent?: number; qualifyWindow?: boolean }) => usageWindowLabel(w, env))
  const windows = Array.isArray(data.windows) ? data.windows : []
  if (!windows.length) return `<div class="usage-empty">${esc(translate('usage_no_windows'))}</div>`
  let html = ''
  let lastGroup: string | undefined
  for (const win of windows) {
    const group = typeof win.groupLabel === 'string' && win.groupLabel.trim() ? win.groupLabel.trim() : undefined
    if (group !== lastGroup) {
      if (group !== undefined) html += `<div class="usage-group-head">${esc(group)}</div>`
      lastGroup = group
    }
    const pooled = win.windowKind !== undefined
    const usedPct = typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent) ? Math.min(100, Math.max(0, win.usedPercent)) : undefined
    const formatAmount = (value: unknown): string | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value.toLocaleString()
      : typeof value === 'string' && /^\d{1,19}$/.test(value) ? BigInt(value).toLocaleString() : undefined
    const nativeRemaining = showLimits ? formatAmount(win.remaining) : undefined
    const parts = win.disabled === true ? [translate('usage_account_restricted')]
      : showLimits && win.unlimited === true ? [translate('usage_unlimited')]
      : usedPct !== undefined ? [`${100 - Math.round(usedPct)}% ${translate('usage_remaining')}`]
        : nativeRemaining !== undefined ? [`${nativeRemaining} ${win.unit || ''} ${translate('usage_remaining')}`.replace(/\s+/g, ' ').trim()]
          : typeof win.remaining === 'number' && Number.isFinite(win.remaining) ? [`${win.remaining.toLocaleString()} ${translate('usage_remaining')}`] : [translate('usage_quota_unknown')]
    if (showLimits && formatAmount(win.total) !== undefined) parts.push(`${translate('trae_usage_limit')}: ${formatAmount(win.total)} ${win.unit || ''}`.trim())
    const expiry = showLimits ? fmtTime(win.expiresAt) : ''
    if (expiry) parts.push(`${translate('usage_expires')} ${expiry}`)
    const countdown = pooled && win.resetNotice === true && win.disabled !== true ? usageFormatCountdown(win.resetsAt, Date.now(), env) : ''
    const reset = pooled ? '' : fmtTime(win.resetsAt)
    if (reset) parts.push(`${translate('usage_resets')} ${reset}`)
    const label = pooled ? antigravityWindowLabel(win, env) : getLabel(win)
    const remainingPct = usedPct !== undefined ? 100 - usedPct : undefined
    const fillClass = pooled && remainingPct !== undefined ? (remainingPct < 10 ? 'high' : remainingPct < 25 ? 'warn' : '') : undefined
    const row = usedPct !== undefined && win.disabled !== true && !(showLimits && win.unlimited === true)
      ? renderUsageBarRow(label, parts.join(' · '), usedPct, { fillClass, labelSub: countdown || undefined }, env)
      : `<div class="usage-row"><div class="usage-row-top"><span class="usage-row-label">${esc(label)}</span><span class="usage-row-value">${esc(parts.join(' · '))}</span></div></div>`
    const description = [win.groupDescription, win.description].filter(Boolean).join(' · ')
    html += row + (description ? `<div class="usage-meta">${esc(description)}</div>` : '')
  }
  return html
}

export function renderAntigravityUsageCredits(
  labelKey: string,
  credits: { used?: number | string; total?: number | string; remaining?: number | string; unit?: string; usedPercent?: number; pools?: Array<{ creditType?: string; creditAmount: string; minimumCreditAmountForUsage?: string }> } | null | undefined,
  showAmounts = false,
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  if (!credits) return ''
  if (showAmounts) {
    const formatAmount = (value: unknown): string | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString()
      : typeof value === 'string' && /^\d{1,19}$/.test(value) && BigInt(value) <= 9223372036854775807n ? BigInt(value).toLocaleString() : undefined
    const parts = ([['remaining', 'usage_remaining'], ['used', 'usage_used'], ['total', 'trae_usage_limit']] as const).flatMap(([field, label]) => {
      const amount = formatAmount(credits[field])
      return amount === undefined ? [] : [`${translate(label)}: ${amount} ${credits.unit || ''}`.trim()]
    })
    return parts.length ? `<div class="usage-row"><div class="usage-row-top"><span class="usage-row-label">${esc(translate(labelKey))}</span><span class="usage-row-value">${esc(parts.join(' · '))}</span></div></div>` : ''
  }
  if (credits.pools?.length) return credits.pools.map(pool => {
    const label = pool.creditType === 'GOOGLE_ONE_AI' ? 'Google One AI' : translate(labelKey)
    const amount = BigInt(pool.creditAmount).toLocaleString()
    const minimum = pool.minimumCreditAmountForUsage === undefined ? '' : ` · ${translate('usage_credit_minimum')} ${BigInt(pool.minimumCreditAmountForUsage).toLocaleString()}`
    return `<div class="usage-meta">${esc(label)}: ${esc(amount)} ${esc(translate('usage_remaining'))}${esc(minimum)}</div>`
  }).join('')
  const fmt = (n: number) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 })
  const total = typeof credits.total === 'number' && Number.isFinite(credits.total) && credits.total > 0 ? credits.total : undefined
  const reported = typeof credits.remaining === 'number' && Number.isFinite(credits.remaining) && credits.remaining >= 0 ? credits.remaining : undefined
  const remaining = reported ?? Math.max(0, (total ?? 0) - Number(credits.used ?? 0))
  if (total === undefined) return `<div class="usage-meta">${esc(translate(labelKey))}: ${fmt(remaining)} ${esc(credits.unit || '')} ${esc(translate('usage_remaining'))}</div>`
  const usedPct = Math.min(100, Math.max(0, typeof credits.usedPercent === 'number' ? credits.usedPercent : (total - remaining) / total * 100))
  const value = `${fmt(remaining)} / ${fmt(total)} ${credits.unit ?? ''} · ${100 - Math.round(usedPct)}% ${translate('usage_remaining')}`
  return renderUsageBarRow(translate(labelKey), value, usedPct, undefined, env)
}

export function renderKiroUsageWindows(
  data: { windows?: Array<{ id?: string; label?: string; remaining?: number; total?: number; used?: number; usedPercent?: number; resetsAt?: number }> },
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const fmtTime = env?.formatTime ?? ((ms?: number) => usageFormatTime(ms, env))
  const rows = Array.isArray(data.windows) ? data.windows : []
  if (!rows.length) return `<div class="usage-empty">${esc(translate('usage_no_windows'))}</div>`
  const format = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 })
  return rows.map(row => {
    const labelKey = row.id?.endsWith('-monthly') ? 'kiro_usage_monthly'
      : row.id?.endsWith('-trial') ? 'kiro_usage_trial'
        : row.id?.includes('-prepaid-') ? 'kiro_usage_prepaid' : undefined
    const label = labelKey ? translate(labelKey) : row.label || translate('kiro_usage_bonus')
    const remaining = typeof row.remaining === 'number' && Number.isFinite(row.remaining) && row.remaining >= 0 ? format(row.remaining) : undefined
    const total = typeof row.total === 'number' && Number.isFinite(row.total) && row.total > 0 ? format(row.total) : undefined
    const parts = [remaining !== undefined
      ? `${remaining}${total !== undefined ? ` / ${total}` : ''} ${translate('kiro_usage_unit')} ${translate('usage_remaining')}`
      : total !== undefined ? `${translate('trae_usage_limit')}: ${total} ${translate('kiro_usage_unit')}` : translate('usage_quota_unknown')]
    const reset = fmtTime(row.resetsAt)
    if (reset) parts.push(`${translate('usage_resets')} ${reset}`)
    if (typeof row.usedPercent === 'number') return renderUsageBarRow(label, parts.join(' · '), row.usedPercent, undefined, env)
    return `<div class="usage-row"><div class="usage-row-top"><span class="usage-row-label">${esc(label)}</span><span class="usage-row-value">${esc(parts.join(' · '))}</span></div></div>`
  }).join('')
}

export function renderTraeUsageCredits(
  credits: { remaining?: number | string; unlimited?: boolean } | null | undefined,
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const amount = credits?.remaining
  const value = credits?.unlimited === true ? translate('usage_unlimited')
    : typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER
      ? amount.toLocaleString(undefined, { maximumFractionDigits: 2 })
      : typeof amount === 'string' && /^\d{1,19}$/.test(amount) && BigInt(amount) <= 9223372036854775807n
        ? BigInt(amount).toLocaleString() : translate('usage_quota_unknown')
  return `<div class="usage-row"><div class="usage-row-top"><span class="usage-row-label">${esc(translate('trae_usage_available'))}</span><span class="usage-row-value">${esc(value)}</span></div></div>`
}

export function renderUsageExtra(extraUsage: ExtraCreditUsage | undefined, env?: UsageRenderEnv) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  if (extraUsage?.billing !== 'extraCredits') return ''
  const format = (value: number) => value.toLocaleString(resolveLang(env) === 'zh' ? 'zh-CN' : 'en-US', { maximumSignificantDigits: 21 })
  const amounts = ([
    ['usage_extra_used', extraUsage.usedCredits],
    ['usage_extra_monthly_limit', extraUsage.monthlyLimit],
  ] as const).flatMap(([key, value]) => typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? [`${translate(key)}: ${format(value)} ${translate('usage_extra_credit_unit')}`] : [])
  const status = typeof extraUsage.enabled === 'boolean'
    ? `<span class="usage-row-value">${esc(translate(extraUsage.enabled ? 'usage_extra_enabled' : 'usage_extra_disabled'))}</span>` : ''
  return `<div class="usage-extra" style="margin-top:10px"><div class="usage-row-top"><span class="usage-row-label">${esc(translate('usage_extra_title'))}</span>${status}</div>`
    + (amounts.length ? `<div class="usage-meta">${esc(amounts.join(' · '))}</div>` : '')
    + `<div class="usage-meta">${esc(translate('usage_extra_billing'))}</div></div>`
}

export function commonUsageErrorText(error: string, translate: (key: string) => string): string | undefined {
  if (error === 'Usage request failed (HTTP 403)') return translate('usage_error_forbidden')
  const httpMatch = /^Usage request failed \(HTTP (\d{3})\)$/u.exec(error)
  if (httpMatch) {
    const status = Number(httpMatch[1])
    const key = status >= 500 && status <= 599 ? 'usage_error_server' : 'usage_error_http'
    return translate(key).replace(/\{status\}/g, httpMatch[1]!)
  }
  if (error === 'Usage request timed out; check your network or proxy' || error === 'Usage request failed (timeout)') {
    return translate('usage_error_timeout')
  }
  if (error === 'Usage request failed (connection reset)') return translate('usage_error_connection_reset')
  if (error === 'Usage request failed (connection refused)') return translate('usage_error_connection_refused')
  if (error === 'Usage request failed (DNS error)') return translate('usage_error_dns')
  if (error === 'Usage request failed (TLS error)') return translate('usage_error_tls')
  if (error === 'Usage request failed (network unreachable)') return translate('usage_error_network_unreachable')
  if (error === 'Usage request failed; check your network connection and retry') return translate('usage_error_network')
  return undefined
}

export function claudeUsageErrorText(error: string, env?: UsageRenderEnv) {
  const translate = env?.tt ?? defaultTt
  if (error === 'Claude login needs renewal; sign in again' || error === 'Usage request failed (HTTP 401)') return translate('usage_claude_login_required')
  if (error === 'Usage request failed (HTTP 429)') return translate('usage_claude_rate_limited')
  return commonUsageErrorText(error, translate) || knownModelSourceErrorText(error, translate, 'subscription') || error
}

export function renderUsageProvider(
  name: string,
  data: { error?: string; plan?: string; state?: string } | null | undefined,
  bodyHtml: string,
  env?: UsageRenderEnv,
) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const plan = data?.plan
    ? `<span class="usage-plan-badge">${esc(String(data.plan))}</span>` : ''
  let body = bodyHtml
  if (data?.state === 'signed_out' && !bodyHtml) {
    body = `<div class="usage-empty">${esc(translate('usage_signed_out'))}</div>`
  } else if (data?.state === 'error' && !bodyHtml) {
    body = `<div class="usage-empty usage-error-text">${esc(translate('usage_error'))}${data?.error ? ` · ${esc(String(data.error).slice(0, 320))}` : ''}</div>`
  }
  return `
    <div class="usage-provider">
      <div class="usage-provider-head">
        <span class="usage-provider-name">${esc(name)}</span>
        ${plan}
      </div>
      ${body}
    </div>`
}

export const USAGE_MODE_PROVIDER_KEYS = {
  subscription: 'usage_provider_claude',
  codex: 'usage_provider_codex',
  cursor: 'usage_provider_cursor',
  qoder: 'usage_provider_qoder',
  qwenwork: 'usage_provider_qwenwork',
  workbuddy: 'usage_provider_workbuddy',
  antigravity: 'usage_provider_antigravity',
  gemini: 'usage_provider_gemini',
  trae: 'usage_provider_trae',
  kiro: 'usage_provider_kiro',
  kimi: 'usage_provider_kimi',
  bailian: 'usage_provider_bailian',
  minimax: 'usage_provider_minimax',
  zhipu: 'usage_provider_zhipu',
  ark: 'usage_provider_ark',
  custom: 'usage_provider_byok',
}

export const USAGE_PRESET_MODE_NAMES = { deepseek: 'DeepSeek', qwen: 'Qwen' }

export type UsageSnapshotPayload = {
  mode: string
  provider?: {
    state?: string
    error?: string
    plan?: string
    subscriptionState?: string
    windows?: Array<{ usedPercent?: number; resetsAt?: number; label?: string; id?: string; qualifyWindow?: boolean; remaining?: number | string; total?: number | string; used?: number | string; unit?: string; expiresAt?: number; disabled?: boolean; unlimited?: boolean; description?: string; groupDescription?: string; groupLabel?: string; windowKind?: string; windowToken?: string; resetNotice?: boolean }>
    extraUsage?: ExtraCreditUsage
    credits?: { used?: number; total?: number; remaining?: number; unlimited?: boolean; unit?: string; usedPercent?: number; pools?: Array<{ creditType?: string; creditAmount: string; minimumCreditAmountForUsage?: string }> }
    orgCredits?: { used?: number; total?: number; remaining?: number; unit?: string; usedPercent?: number }
    unlimited?: boolean
    quotaAvailable?: boolean
    consoleLoggedIn?: boolean
    account?: string
    region?: string
    expiresAt?: number
    resetsAt?: number
    models?: Array<{ name?: string; model?: string; provider?: string; costUsd?: number }>
    accounts?: Array<{ id?: string; label?: string; isCurrent?: boolean; state?: string; error?: string; plan?: string; windows?: Array<{ usedPercent?: number; resetsAt?: number; label?: string; id?: string; qualifyWindow?: boolean; groupLabel?: string; windowKind?: string; windowToken?: string; resetNotice?: boolean }>; extraUsage?: ExtraCreditUsage; credits?: any }>
  }
}

export function renderUsageSnapshot(snapshot: UsageSnapshotPayload, env?: UsageRenderEnv) {
  const translate = env?.tt ?? defaultTt
  const esc = env?.escapeHtml ?? defaultEscapeHtml
  const fmtTime = env?.formatTime ?? ((ms?: number) => usageFormatTime(ms, env))
  const mode = snapshot.mode
  const provider = snapshot.provider || { state: 'error', error: 'empty snapshot' }
  let data = mode === 'cursor' && provider.error ? { ...provider, error: cursorErrorText(provider.error, translate) } : provider
  if (mode === 'subscription' && data.error) data = { ...data, error: claudeUsageErrorText(data.error, env) }
  if (mode === 'kiro' && data.error) data = { ...data, error: knownKiroAuthErrorText(data.error, translate) || data.error }
  if (mode === 'antigravity' && data.error) data = { ...data, error: knownAntigravityErrorText(data.error, translate) || data.error }
  if (mode === 'qwenwork' && data.error) {
    const key = ({
      qwenwork_login_expired: 'usage_qwenwork_login_required',
      qwenwork_refresh_failed: 'usage_qwenwork_refresh_failed',
      qwenwork_credential_changed: 'usage_qwenwork_credential_changed',
      qwenwork_credential_write_failed: 'usage_qwenwork_credential_write_failed',
    } as Record<string, string>)[data.error]
    if (key) data = { ...data, error: translate(key) }
  }
  if (data.error) {
    const common = commonUsageErrorText(data.error, translate)
    if (common) {
      data = { ...data, error: common }
    } else {
      const known = knownModelSourceErrorText(data.error, translate, mode)
      if (known) data = { ...data, error: known }
    }
  }
  const nameKey = (USAGE_MODE_PROVIDER_KEYS as Record<string, string>)[mode]
  const name = nameKey ? translate(nameKey) : ((USAGE_PRESET_MODE_NAMES as Record<string, string>)[mode] || mode)
  let body = ''
  const hasQueuedAccounts = (mode === 'subscription' || mode === 'antigravity') && Array.isArray(data.accounts) && data.accounts.length > 0
  if (data.state === 'ok' || hasQueuedAccounts) {
    if (mode === 'subscription' && Array.isArray(data.accounts) && data.accounts.length > 0) {
      body = data.accounts.map((row, index) => {
        const label = esc(formatPrivacyAccountLabel(String(row.label || ''), translate('usage_provider_claude'), index))
        const current = row.isCurrent ? `<span class="usage-plan-badge">${esc(translate('usage_account_current'))}</span>` : ''
        const inner = row.state === 'error'
          ? `<div class="usage-empty usage-error-text">${esc(translate('usage_error'))}${row.error ? ` · ${esc(claudeUsageErrorText(String(row.error), env).slice(0, 320))}` : ''}</div>`
          : renderUsageWindows(row, env) + renderUsageExtra(row.extraUsage, env)
        const gap = index > 0 ? ' style="margin-top:10px"' : ''
        return `<div class="usage-account"${gap}><div class="usage-provider-head"><span class="usage-provider-name">${label}</span>${current}</div>${inner}</div>`
      }).join('')
    } else if (mode === 'antigravity' && Array.isArray(data.accounts) && data.accounts.length > 0) {
      body = data.accounts.map((row: any, index: number) => {
        const label = esc(formatPrivacyAccountLabel(String(row.label || ''), translate('antigravity_account_fallback'), index))
        const rowPlan = row.plan ? `<span class="usage-plan-badge">${esc(String(row.plan))}</span>` : ''
        const current = row.isCurrent ? `<span class="usage-plan-badge">${esc(translate('usage_account_current'))}</span>` : ''
        const inner = row.state === 'error'
          ? `<div class="usage-empty usage-error-text">${esc(translate('usage_error'))}${row.error ? ` · ${esc(String(knownAntigravityErrorText(String(row.error), translate) || row.error).slice(0, 320))}` : ''}</div>`
          : renderAntigravityUsageWindows(row, false, env) + (row.credits ? renderAntigravityUsageCredits('usage_qoder_personal', row.credits, false, env) : '')
        const gap = index > 0 ? ' style="margin-top:10px"' : ''
        return `<div class="usage-account"${gap}><div class="usage-provider-head"><span class="usage-provider-name">${label}</span>${rowPlan}${current}</div>${inner}</div>`
      }).join('')
    } else if (mode === 'kiro') {
      body = renderKiroUsageWindows(data as { windows?: Array<{ id?: string; label?: string; remaining?: number; total?: number; used?: number; usedPercent?: number; resetsAt?: number }> }, env)
    } else if (mode === 'trae') {
      body = renderTraeUsageCredits(data.credits, env)
    } else if (mode === 'antigravity') {
      body = renderAntigravityUsageWindows(data, false, env)
      if (data.credits) body += renderAntigravityUsageCredits('usage_qoder_personal', data.credits, false, env)
    } else if (mode === 'subscription' || mode === 'codex' || mode === 'cursor' || mode === 'kimi' || mode === 'minimax') {
      body = renderUsageWindows(data, env)
      if (mode === 'subscription') body += renderUsageExtra(data.extraUsage, env)
      if (mode === 'minimax' && data.quotaAvailable === false) {
        body = `<div class="usage-empty">${esc(translate('minimax_usage_console_hint'))}</div>`
      } else if (mode === 'minimax') {
        body += `<div class="usage-meta">${esc(translate('minimax_usage_console_hint'))}</div>`
      }
    } else if (mode === 'qoder' || mode === 'qwenwork' || mode === 'workbuddy') {
      body = renderUsageCredits('usage_qoder_personal', data.credits, env)
        + renderUsageCredits('usage_qoder_org', data.orgCredits, env)
      if (!body) {
        body = data.unlimited === true
          ? `<div class="usage-empty">${esc(translate('usage_unlimited'))}</div>`
          : `<div class="usage-empty">${esc(translate('usage_no_windows'))}</div>`
      }
      const expires = fmtTime(data.expiresAt)
      if (expires) body += `<div class="usage-meta">${esc(translate('usage_expires'))} ${esc(expires)}</div>`
    } else if (mode === 'custom') {
      body = (data.models || []).map((m) => `
        <div class="usage-byok-item">
          <span class="usage-byok-name">${esc(m.name || m.model || '')}</span>
          <span class="usage-byok-model">${esc(m.provider || '')} · ${esc(m.model || '')}</span>
        </div>`).join('')
        + `<div class="usage-meta">${esc(translate('usage_byok_metered'))}</div>`
    } else if (mode === 'bailian') {
      body = data.windows && data.windows.length
        ? renderUsageWindows(data, env)
        : data.subscriptionState === 'expired' || data.subscriptionState === 'invalid_key'
          ? `<div class="usage-empty">${esc(translate(data.subscriptionState === 'expired' ? 'bailian_subscription_expired' : 'bailian_key_invalid'))}</div>`
          : `<div class="usage-empty">${esc(translate('bailian_usage_console_hint'))}</div>`
    } else if (mode === 'zhipu') {
      body = data.windows && data.windows.length
        ? renderUsageWindows(data, env)
        : `<div class="usage-empty">${esc(translate('zhipu_usage_console_hint'))}</div>`
    } else if (mode === 'ark') {
      body = data.windows && data.windows.length
        ? renderUsageWindows(data, env)
        : `<div class="usage-empty">${esc(translate('ark_usage_console_hint'))}</div>`
    } else if (mode === 'gemini') {
      body = `<div class="usage-empty">${esc(translate('gemini_usage_console_hint'))}</div>`
    } else {
      body = `<div class="usage-empty">${esc(translate('usage_byok_metered'))}</div>`
    }
  }
  return renderUsageProvider(name, mode === 'antigravity' && hasQueuedAccounts ? { ...data, plan: undefined } : data, body, env)
}

export interface UsageDashboardDeps {
  getComposerPreferencesSnapshot: () => { sessionId?: string | null; hostId?: string | null; source?: string | null } | null
  currentComposerHostId: (sessionId?: string | null) => string | null | undefined
  uncoveredViewportRight: () => number
  fetchSubscriptionsUsage: (sessionId: string | null | undefined, opts: any) => Promise<any>
  onAppPreferencesChanged?: (cb: (payload: { key?: string }) => void) => (() => void) | undefined
}

export function createUsageDashboardController(deps: UsageDashboardDeps) {
  const usageSnapshotCache = createUsageSnapshotCache<UsageSnapshotPayload>(typeof localStorage !== 'undefined' ? localStorage : null)
  const sessionUsageModes = new Map<string, string>()

  function usageSessionModeKey(sessionId: string | null | undefined, scope: string): string {
    return `${scope}::${sessionId || ''}`
  }

  function resolveExpectedUsageMode(sessionId: string | null | undefined, scope: string): string | null {
    const key = sessionId || ''
    const snapshot = deps.getComposerPreferencesSnapshot()
    if (
      snapshot
      && (snapshot.sessionId || '') === key
      && (snapshot.hostId || '') === scope
      && snapshot.source
    ) {
      return snapshot.source
    }
    return sessionUsageModes.get(usageSessionModeKey(sessionId, scope)) ?? null
  }

  async function loadUsageDashboardInto(body: HTMLElement, popover?: HTMLElement | null, reason: UsageLoadReason = 'open') {
    const sessionId = window.currentSessionId
    const scope = deps.currentComposerHostId(sessionId) || ''
    const refreshBtn = (popover ?? body.closest('.usage-popover'))?.querySelector<HTMLElement>('[data-refresh]') ?? null
    await driveUsageDashboardLoad({
      body,
      refreshBtn,
      sessionId,
      currentSessionId: () => window.currentSessionId,
      scope,
      currentScope: () => deps.currentComposerHostId(window.currentSessionId) || '',
      expectedMode: resolveExpectedUsageMode(sessionId, scope),
      reason,
      cache: usageSnapshotCache,
      fetchSnapshot: (sid, opts) => deps.fetchSubscriptionsUsage(sid, opts),
      renderSnapshot: renderUsageSnapshot,
      renderLoading: () => (window as { klsLoading?: { render: () => string } }).klsLoading!.render(),
      renderError: message => `<div class="usage-empty usage-error-text">${defaultEscapeHtml(defaultTt('usage_error'))} · ${defaultEscapeHtml(message)}</div>`,
      onResolvedMode: (sid, mode, resolvedScope) => { sessionUsageModes.set(usageSessionModeKey(sid, resolvedScope), mode) },
    })
  }

  function openUsageDashboard(anchorBtn: HTMLElement) {
    const existing = document.querySelector('.usage-popover')
    if (existing) { existing.dispatchEvent(new CustomEvent('usage:close')); return }
    const pop = document.createElement('div')
    pop.className = 'usage-popover'
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', defaultTt('usage_dashboard_aria'))
    const rect = anchorBtn.getBoundingClientRect()
    const popoverLeft = Math.max(8, Math.round(rect.right + 12))
    if (popoverLeft + 340 > deps.uncoveredViewportRight() - 8) {
      pop.setAttribute('data-klaus-native-suspend', 'true')
    }
    pop.innerHTML = `
    <div class="usage-popover-head">
      <span class="usage-popover-title">${defaultEscapeHtml(defaultTt('usage_dashboard_title'))}</span>
      <button class="usage-popover-refresh" data-refresh aria-label="${defaultEscapeHtml(defaultTt('usage_refresh'))}">
        ${klausIcon('refresh', { size: 14 })}
      </button>
    </div>
    <div class="usage-popover-body" id="usage-popover-body"></div>`
    ;(ensureFloatingRoot(document) ?? document.body).appendChild(pop)
    anchorBtn.setAttribute('aria-expanded', 'true')
    const usageFloating = autoUpdateFloating(anchorBtn, pop, {
      placement: 'right',
      align: 'end',
      offset: 12,
      margin: 10,
      respectNativeOverlayInset: !pop.hasAttribute('data-klaus-native-suspend'),
      scrollBehavior: 'reposition',
      onDisconnect: () => close(),
    })
    const body = pop.querySelector('#usage-popover-body') as HTMLElement
    const onAuthChange = () => { void loadUsageDashboardInto(body, pop, 'auth-change') }
    const onSessionChange = () => { void loadUsageDashboardInto(body, pop, 'session-change') }
    const unsubscribePreferences = deps.onAppPreferencesChanged?.(({ key }: { key?: string }) => {
      if (key === 'auth_mode' || key === PRIVACY_MODE_KEY) onAuthChange()
      else if (key === 'composer.main_model') onSessionChange()
    })
    const close = () => {
      usageFloating.dispose()
      unregisterOverlay('usage-popover')
      pop.remove()
      anchorBtn.setAttribute('aria-expanded', 'false')
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onDocClick)
      window.removeEventListener('klaus:auth-mode-changed', onAuthChange)
      window.removeEventListener('klaus:privacy-mode-change', onAuthChange)
      window.removeEventListener('klaus:session-change', onSessionChange)
      window.removeEventListener('klaus:draft-device-changed', onSessionChange)
      unsubscribePreferences?.()
    }
    registerOverlay('usage-popover', close)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    const onDocClick = (e: MouseEvent) => { if (!pop.contains(e.target as Node) && e.target !== anchorBtn && !anchorBtn.contains(e.target as Node)) close() }
    pop.addEventListener('usage:close', close)
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onDocClick)
    window.addEventListener('klaus:auth-mode-changed', onAuthChange)
    window.addEventListener('klaus:privacy-mode-change', onAuthChange)
    window.addEventListener('klaus:session-change', onSessionChange)
    window.addEventListener('klaus:draft-device-changed', onSessionChange)
    pop.querySelector('[data-refresh]')?.addEventListener('click', (e) => { e.stopPropagation(); void loadUsageDashboardInto(body, pop, 'refresh') })
    void loadUsageDashboardInto(body, pop, 'open')
  }

  function clearCache() {
    usageSnapshotCache.clear()
    sessionUsageModes.clear()
  }

  return {
    openUsageDashboard,
    clearCache,
  }
}
