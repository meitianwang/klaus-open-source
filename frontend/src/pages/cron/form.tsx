import { modelOptionsForValue, type CursorModelMetadata } from '../../../../shared/cursor-model-catalog'
// Cron 任务表单弹窗（迁自 js/cron.js 的 openForm/saveForm 一族）：
// 频率下拉 + 一次性日期日历 + 滚轮时间 + 时区自动完成 + 通道绑定。
// cron-modal / cron-dd / cron-date / cron-time / cron-tz 类名与旧版逐一对应；
// 弹层全部 position:fixed（escape modal overflow），单开语义由 openPopup 态承担。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode, RefObject } from 'react'
import { autoUpdateFloating, ensureFloatingRoot, positionFloatingElement } from '../../app/floating-position'
import { useT } from '../../i18n'
import { rawIconHtml } from '../../components/Icon'
import { AUTH_MODE_ORDER, sourceLabel } from '../settings/model-shared'
import { BotAvatar, BotNeutralOptionAvatar } from '../bots/BotAvatar'
import { refreshBotsList, useBotsState } from '../bots/store'
import {
  buildCronChannelSelectState, CRON_EXECUTION_MODES, cronExecutionMode, resolveCronChannelBindingSelection, selectedCronChannelId,
  channelLabelOf, compileSchedule, cronExecutionValue, cronPermissionPreset, fmtDate, pad2,
  parseCronExecutionValue, parseSchedule, resolvedCronTaskTimezone, retainedCronTaskFields,
} from './data'
import type { ConnectedCronChannel, CronExecutionMode, CronPermissionPreset, CronTask } from './data'
import { cronThinkingItems, cronThinkingLevels, cronThinkingSelection, cronThinkingValue, DEFAULT_THINKING_LEVEL, THINKING_LEVELS } from './model-thinking'
import styles from './cron.module.css'

const w = () => window as any

interface ModelOption extends CursorModelMetadata { value: string; label: string; description?: string; supportedThinkingLevels?: string[]; defaultThinkingLevel?: string }

// Position a popup below its anchor using viewport coords and device-pixel
// snapping. Flips above or shifts horizontally when near viewport edges.
export function positionPopup(anchor: HTMLElement, popup: HTMLElement): void {
  positionFloatingElement(anchor, popup, {
    placement: 'bottom',
    align: 'start',
    offset: 4,
    margin: 8,
    respectNativeOverlayInset: false,
  })
}

type PopupId = 'freq' | 'weekday' | 'monthday' | 'date' | 'time' | 'tz' | 'source' | 'model' | 'thinking' | 'bot' | 'location' | 'permission' | 'executionMode' | 'channel' | null

// ---- Custom dropdown (button + floating panel) ----
// Preferred over a native <select> so the open panel matches Klaus styling
// rather than rendering as an OS-native list with system accent colors.
function CronDd({ id, cls, value, items, hidden, open, onToggle, onPick }: {
  id: string
  cls: string
  value: string
  items: Array<{ value: string; label: string; leading?: ReactNode }>
  hidden?: boolean
  open: boolean
  onToggle: () => void
  onPick: (value: string) => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const current = items.find(item => item.value === value)

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panelRef.current) return
    const handle = autoUpdateFloating(triggerRef.current, panelRef.current, {
      placement: 'bottom',
      align: 'start',
      offset: 4,
      margin: 8,
      respectNativeOverlayInset: false,
      scrollBehavior: 'reposition',
    })
    return () => handle.dispose()
  }, [open, items.length])

  const panelNode = open ? (
    <div
      className={`${styles['cron-dd-panel']} ${cls}`.trim()}
      data-cron-dd-owner={id}
      role="listbox"
      ref={panelRef}
      onClick={(e) => {
        const item = (e.target as Element).closest(`.${styles['cron-dd-item']}`) as HTMLElement | null
        if (!item) return
        e.stopPropagation()
        onPick(item.dataset.value || '')
      }}
    >
      {items.map(item => (
        <button
          type="button"
          key={item.value}
          className={`${styles['cron-dd-item']}${item.value === value ? ' is-selected' : ''}`}
          data-value={item.value}
          role="option"
        >
          {item.leading && (
            <span className={styles['cron-dd-leading']} aria-hidden="true">{item.leading}</span>
          )}
          <span className={styles['cron-dd-item-label']}>{item.label}</span>
        </button>
      ))}
    </div>
  ) : null

  const portalTarget = typeof document !== 'undefined' ? (ensureFloatingRoot(document) ?? document.body) : null

  return (
    <div className={`${styles['cron-dd']} ${cls}${open ? ' open' : ''}`} id={id} data-value={value} hidden={hidden} ref={rootRef}>
      <button type="button" ref={triggerRef} className={styles['cron-dd-trigger']} onClick={(e) => { e.stopPropagation(); onToggle() }}>
        {current?.leading && (
          <span className={styles['cron-dd-leading']} aria-hidden="true">{current.leading}</span>
        )}
        <span className="cron-dd-text">{current?.label ?? value}</span>
        <span style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: rawIconHtml('cron-dd-caret') }} />
      </button>
      {panelNode && (portalTarget ? createPortal(panelNode, portalTarget) : panelNode)}
    </div>
  )
}

// ---- Wheel time picker (two scrollable columns, snap-on-scroll) ----
const WHEEL_ITEM_H = 32
const WHEEL_VISIBLE = 7   // odd: center row is active
const WHEEL_PAD = Math.floor(WHEEL_VISIBLE / 2) * WHEEL_ITEM_H
const HOUR_VALUES = Array.from({ length: 24 }, (_, i) => i)
const MINUTE_VALUES = Array.from({ length: 60 }, (_, i) => i)

function Wheel({ kind, values, wheelRef, onSettle }: {
  kind: string
  values: number[]
  wheelRef: RefObject<HTMLDivElement | null>
  onSettle: () => void
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncActive = (el: HTMLElement) => {
    const idx = Math.round(el.scrollTop / WHEEL_ITEM_H)
    el.querySelectorAll(`.${styles['cron-wheel-item']}`).forEach((it, i) => it.classList.toggle('is-active', i === idx))
  }
  return (
    <div
      className={styles['cron-wheel']}
      data-wheel={kind}
      aria-label={kind === 'hour' ? 'Hour' : 'Minute'}
      ref={wheelRef}
      onScroll={(e) => {
        const el = e.currentTarget
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => { syncActive(el); onSettle() }, 90)
      }}
      onClick={(e) => {
        const item = (e.target as Element).closest(`.${styles['cron-wheel-item']}`)
        if (!item) return
        const parent = item.parentElement as HTMLElement
        const idx = [...parent.querySelectorAll(`.${styles['cron-wheel-item']}`)].indexOf(item)
        parent.scrollTo({ top: idx * WHEEL_ITEM_H, behavior: 'smooth' })
      }}
    >
      <div className={styles['cron-wheel-pad']} style={{ height: WHEEL_PAD + 'px' }} />
      {values.map(v => (
        <button type="button" className={styles['cron-wheel-item']} data-value={String(v)} key={v}>{pad2(v)}</button>
      ))}
      <div className={styles['cron-wheel-pad']} style={{ height: WHEEL_PAD + 'px' }} />
    </div>
  )
}

// ---- Calendar date picker (YYYY-MM-DD) ----
const DAY_SHORT = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

function CalendarGrid({ viewY, viewM, selected, onPick }: {
  viewY: number
  viewM: number
  selected: string
  onPick: (iso: string) => void
}) {
  const first = new Date(viewY, viewM, 1)
  const startDow = first.getDay()
  const daysInMonth = new Date(viewY, viewM + 1, 0).getDate()
  const daysInPrev = new Date(viewY, viewM, 0).getDate()
  const cells: Array<{ day: number; other: boolean; iso?: string }> = []
  // Previous month tail
  for (let i = startDow - 1; i >= 0; i--) {
    cells.push({ day: daysInPrev - i, other: true })
  }
  // Current month
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ day: d, other: false, iso: fmtDate(viewY, viewM + 1, d) })
  }
  // Next month leading — pad to 42 cells (6 rows)
  let next = 1
  while (cells.length < 42) cells.push({ day: next++, other: true })
  return (
    <div className={styles['cron-date-grid']} onClick={(e) => {
      const cell = (e.target as Element).closest(`.${styles['cron-date-cell']}[data-iso]`) as HTMLElement | null
      if (cell?.dataset.iso) onPick(cell.dataset.iso)
    }}>
      {cells.map((c, i) => {
        const isSel = !!c.iso && c.iso === selected
        const cls = styles['cron-date-cell'] + (c.other ? ' ' + styles['is-other'] : '') + (isSel ? ' is-selected' : '')
        return c.iso
          ? <button type="button" className={cls} data-iso={c.iso} key={i}>{c.day}</button>
          : <span className={cls} key={i}>{c.day}</span>
      })}
    </div>
  )
}

function defaultIsoToday(): string {
  const d = new Date()
  return fmtDate(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

// Time picker default for new tasks — the user usually wants "something
// near now" rather than a pinned 09:00. Edit flows still restore the
// stored hour/minute via the parsed hour/minute branch.
function defaultTimeNow(): { h: number; m: number } {
  const d = new Date()
  return { h: d.getHours(), m: d.getMinutes() }
}

export interface CronFormResult {
  saved: boolean
}

export function CronTaskFormModal({ existing, onClose, onSaved }: {
  existing: CronTask | null
  onClose: () => void
  onSaved: (intent?: 'run') => void
}) {
  const t = useT()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const editingId = existing?.id ?? null
  const initialLocation = cronExecutionValue(existing)

  // ---- Schedule picker state（openForm 的初始化逻辑内嵌在 useState 惰性求值里） ----
  const initial = (() => {
    const parsed = parseSchedule(existing?.schedule, !!existing?.deleteAfterRun)
    const now = defaultTimeNow()
    if (parsed) {
      return {
        freq: parsed.freq,
        hour: parsed.hour != null ? Number(parsed.hour) : now.h,
        minute: parsed.minute != null ? Number(parsed.minute) : now.m,
        weekday: parsed.weekday ?? '1',
        monthday: parsed.monthday ?? '1',
        interval: parsed.interval ?? '30',
        isoDate: parsed.isoDate ?? defaultIsoToday(),
        custom: '',
      }
    }
    if (existing?.schedule) {
      return { freq: 'custom', hour: now.h, minute: now.m, weekday: '1', monthday: '1', interval: '30', isoDate: defaultIsoToday(), custom: existing.schedule }
    }
    return { freq: 'daily', hour: now.h, minute: now.m, weekday: '1', monthday: '1', interval: '30', isoDate: defaultIsoToday(), custom: '' }
  })()

  const [freq, setFreq] = useState(initial.freq)
  const [weekday, setWeekday] = useState(initial.weekday)
  const [monthday, setMonthday] = useState(initial.monthday)
  const [isoDate, setIsoDate] = useState(initial.isoDate)
  const [time, setTime] = useState({ h: initial.hour, m: initial.minute })
  const [openPopup, setOpenPopup] = useState<PopupId>(null)
  // currently displayed month (independent of selection)
  const [dateView, setDateView] = useState(() => {
    const [y, m] = initial.isoDate.split('-').map(Number)
    return { y, m: m - 1 }
  })

  const nameRef = useRef<HTMLInputElement>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const intervalRef = useRef<HTMLInputElement>(null)
  const customRef = useRef<HTMLInputElement>(null)
  const tzInputRef = useRef<HTMLInputElement>(null)
  const wheelHourRef = useRef<HTMLDivElement>(null)
  const wheelMinuteRef = useRef<HTMLDivElement>(null)
  const datePopupRef = useRef<HTMLDivElement>(null)
  const dateTriggerRef = useRef<HTMLButtonElement>(null)
  const timePopupRef = useRef<HTMLDivElement>(null)
  const timeTriggerRef = useRef<HTMLButtonElement>(null)
  const tzPanelRef = useRef<HTMLDivElement>(null)
  const modalBodyRef = useRef<HTMLDivElement>(null)

  // ---- Timezone autocomplete (input + filtered Klaus-styled panel) ----
  const [tzQuery, setTzQuery] = useState(existing?.timezone ?? '')
  const tzAll: string[] = (() => {
    try { return (Intl as any).supportedValuesOf?.('timeZone') || [] } catch { return [] }
  })()
  const tzMatches = (tzQuery.trim()
    ? tzAll.filter(z => z.toLowerCase().includes(tzQuery.trim().toLowerCase()))
    : tzAll
  ).slice(0, 60)

  const [channelState, setChannelState] = useState(() => buildCronChannelSelectState(existing?.channelBinding, null, t, channelLabelOf))
  const channelOptions = channelState.options
  const [channelSelection, setChannelSelection] = useState(channelState.initialValue)
  const [channelOwnerIds, setChannelOwnerIds] = useState<Record<string, string>>({})
  const userTouchedChannelRef = useRef(false)
  const [channelHint, setChannelHint] = useState({ text: '', warning: false })
  const [channelReloadSequence, setChannelReloadSequence] = useState(0)
  const selectedChannel = selectedCronChannelId(channelSelection, existing?.channelBinding)
  const qqWarning = selectedChannel === 'qqbot' || selectedChannel === 'qq'
  const [executionMode, setExecutionMode] = useState<CronExecutionMode>(() => cronExecutionMode(existing?.executionMode))
  const [reuseSession, setReuseSession] = useState(() => existing?.reuseSession === true)
  const botsSnap = useBotsState()
  const [botIdValue, setBotIdValue] = useState<string>(() => existing?.botId?.trim() || '')
  useEffect(() => {
    if (!botsSnap.loaded) void refreshBotsList()
  }, [botsSnap.loaded])
  const botItems = (() => {
    const base: Array<{ value: string; label: string; leading?: ReactNode }> = [
      { value: '', label: t('cron_form_bot_none'), leading: <BotNeutralOptionAvatar size={18} /> },
      ...botsSnap.bots.map(bot => ({
        value: bot.id,
        label: bot.name,
        leading: (
          <BotAvatar
            tone={bot.tone}
            glyph={bot.glyph}
            avatarUrl={bot.avatarDataUrl}
            size={18}
          />
        ),
      })),
    ]
    if (botIdValue && !base.some(item => item.value === botIdValue)) {
      base.splice(1, 0, {
        value: botIdValue,
        label: botIdValue,
        leading: <BotAvatar tone="slate" glyph="bot" size={18} />,
      })
    }
    return base
  })()

  // ---- Execution location: an ordinary session, one project, or every folder in a workspace. ----
  const [locationItems, setLocationItems] = useState<Array<{ value: string; label: string }>>([
    { value: '', label: t('cron_form_project_none') },
  ])
  const [locationValue, setLocationValue] = useState(initialLocation)
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = useState(false)
  const [permissionPreset, setPermissionPreset] = useState<CronPermissionPreset>(() => cronPermissionPreset(existing?.permissionPreset))
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      let projects: Array<{ root: string; label: string }> = []
      const labels: Record<string, string> = {}
      try {
        const state = await w().klaus.projects?.list?.()
        const roots = Array.isArray(state?.roots)
          ? state.roots.map((root: any) => (typeof root === 'string' ? root : root?.path)).filter((value: any) => typeof value === 'string' && !value.startsWith('ssh://'))
          : []
        if (state?.labels && typeof state.labels === 'object') Object.assign(labels, state.labels)
        projects = [...new Set<string>(roots)].map(root => ({
          root,
          label: labels[root] || root.split('/').filter(Boolean).pop() || root,
        }))
      } catch {}
      let workspaces: Array<{ id: string; name: string }> = []
      let failed = false
      try {
        const state = await w().klaus.workspaces?.list?.()
        workspaces = (Array.isArray(state?.workspaces) ? state.workspaces : [])
          .filter((row: any) => row && typeof row.id === 'string' && row.id)
          .map((row: any) => ({ id: row.id, name: typeof row.name === 'string' && row.name ? row.name : row.id }))
      } catch { failed = true }
      if (cancelled) return
      const items: Array<{ value: string; label: string }> = [
        { value: '', label: t('cron_form_project_none') },
        ...projects.map(project => ({
          value: `project:${project.root}`,
          label: t('cron_form_project_label').replace('{name}', project.label),
        })),
        ...workspaces.map(workspace => ({
          value: `workspace:${workspace.id}`,
          label: t('cron_form_workspace_label').replace('{name}', workspace.name),
        })),
      ]
      // A saved location that is no longer available stays selected. Clearing it
      // here would silently turn a project or workspace run into an ordinary one.
      if (initialLocation.startsWith('project:')) {
        const root = initialLocation.slice('project:'.length)
        if (!items.some(item => item.value === initialLocation)) {
          const name = labels[root] || root.split('/').filter(Boolean).pop() || root
          items.splice(1, 0, { value: initialLocation, label: t('cron_form_project_unavailable').replace('{name}', name) })
        }
      } else if (initialLocation.startsWith('workspace:')) {
        const id = initialLocation.slice('workspace:'.length)
        if (!items.some(item => item.value === initialLocation)) {
          const label = failed ? t('cron_form_workspace_label').replace('{name}', id)
            : t('cron_form_workspace_unavailable').replace('{name}', id)
          items.splice(1, 0, { value: initialLocation, label })
        }
      }
      setLocationItems(items)
      setWorkspaceLoadFailed(failed)
    })()
    return () => { cancelled = true }
  }, [])

  // ---- Model source & model & thinking（对齐输入区两级模型菜单） ----
  // The stored value is the full session mode (`source:id`), the same shape the
  // composer pins onto a conversation. The form splits it into a source pick
  // plus a per-source catalog pick; an empty model means the app default.
  const [modelValue, setModelValue] = useState(existing?.model ?? '')
  const sourcePrefixOf = (mode: string) => AUTH_MODE_ORDER.find(source => mode.startsWith(source + ':')) ?? ''
  const [sourceValue, setSourceValue] = useState(() => sourcePrefixOf(existing?.model ?? ''))
  const [sourceItems, setSourceItems] = useState<Array<{ value: string; label: string }>>([])
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([])
  const [thinkingValue, setThinkingValue] = useState(
    existing?.thinking && THINKING_LEVELS.includes(existing.thinking) ? existing.thinking : DEFAULT_THINKING_LEVEL,
  )
  const thinkingLevelsOf = (value: string) => sourceValue === 'cursor' && !value.startsWith('cursor:') ? [] : cronThinkingLevels(modelOptions, value)
  const displayedThinking = cronThinkingValue(modelOptions, modelValue, thinkingValue)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      // Every supported source uses the user's own provider credentials.
      let current = ''
      try { current = String((await w().klaus.session.getMainModel(null, { resolve: false }))?.source || '') } catch {}
      if (cancelled) return
      setSourceItems(AUTH_MODE_ORDER.map(source => ({ value: source, label: sourceLabel(source) })))
      if (!sourceValue) setSourceValue(current && AUTH_MODE_ORDER.includes(current) ? current : (AUTH_MODE_ORDER[0] ?? ''))
    })()
    return () => { cancelled = true }
  }, [])
  // The model catalog belongs to the picked source; switching source reloads it.
  useEffect(() => {
    if (!sourceValue) return
    let cancelled = false
    ;(async () => {
      let rows: ModelOption[] = []
      try {
        const result = await w().klaus.session.getMainModelOptions(sourceValue)
        const options: ModelOption[] = Array.isArray(result?.options) ? result.options : []
        rows = options
          .map(option => ({ ...option, value: String(option.value || '') }))
          .filter(option => option.value && option.value !== 'auto')
      } catch {}
      if (!cancelled) setModelOptions(rows)
    })()
    return () => { cancelled = true }
  }, [sourceValue])
  // The source the model row shows: the stored pick wins over the browsing pick.
  const activeSource = sourcePrefixOf(modelValue) || sourceValue

  // ---- Notification policy（默认仅失败通知） ----
  const [notifyPolicy, setNotifyPolicy] = useState<'' | 'all_runs' | 'failed_runs_only'>(
    existing?.notificationPolicy === 'all_runs' ? 'all_runs' : '',
  )

  useEffect(() => {
    let cancelled = false
    const run = async () => {
      try {
        const channels = await w().klaus.channels.list()
        if (!Array.isArray(channels)) throw new Error(t('cron_form_channel_load_failed'))
        const loadedChannels = await Promise.all(channels.map(async (ch): Promise<ConnectedCronChannel> => {
          const ownerId = ch.connected ? await w().klaus.settings.kv.get(`channel.${ch.id}.owner_id`) : null
          return { id: ch.id, connected: ch.connected, ownerId: ownerId == null ? null : String(ownerId) }
        }))
        if (cancelled) return
        const state = buildCronChannelSelectState(existing?.channelBinding, loadedChannels, t, channelLabelOf)
        setChannelOwnerIds(Object.fromEntries(loadedChannels.flatMap(ch => ch.ownerId?.trim() ? [[ch.id, ch.ownerId]] : [])))
        setChannelState(state)
        if (!userTouchedChannelRef.current) setChannelSelection(state.initialValue)
        setChannelHint({ text: state.pendingDmLabels.length
          ? t('cron_form_channel_hint_dm') + state.pendingDmLabels.join(', ') + t('cron_form_channel_hint_dm_suffix')
          : t('cron_form_channel_hint'), warning: false })
      } catch {
        if (cancelled) return
        const state = buildCronChannelSelectState(existing?.channelBinding, null, t, channelLabelOf)
        setChannelState(state)
        if (!userTouchedChannelRef.current) setChannelSelection(state.initialValue)
        setChannelHint({ text: t('cron_form_channel_load_failed'), warning: true })
      }
    }
    void run()
    return () => { cancelled = true }
  }, [channelReloadSequence])

  useEffect(() => {
    const timer = setTimeout(() => nameRef.current?.focus(), 50)
    return () => clearTimeout(timer)
  }, [])

  // Escape：关掉浮层 + 关表单（旧版两个 document 监听同时命中，语义一致）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpenPopup(null)
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  // 外点关浮层（点击 trigger 自身已 stopPropagation）。
  useEffect(() => {
    const onDocClick = () => setOpenPopup(null)
    document.addEventListener('click', onDocClick)
    return () => document.removeEventListener('click', onDocClick)
  }, [])

  const togglePopup = (id: Exclude<PopupId, null>) => {
    setOpenPopup(prev => (prev === id ? null : id))
  }

  // Position date/time/timezone popups synchronously before paint and track anchor movement.
  useLayoutEffect(() => {
    let floating: { dispose: () => void } | null = null
    let wheelRaf = 0
    if (openPopup === 'date' && dateTriggerRef.current && datePopupRef.current) {
      floating = autoUpdateFloating(dateTriggerRef.current, datePopupRef.current, {
        placement: 'bottom',
        align: 'start',
        offset: 4,
        margin: 8,
        respectNativeOverlayInset: false,
        scrollBehavior: 'reposition',
      })
    } else if (openPopup === 'time' && timeTriggerRef.current && timePopupRef.current) {
      floating = autoUpdateFloating(timeTriggerRef.current, timePopupRef.current, {
        placement: 'bottom',
        align: 'start',
        offset: 4,
        margin: 8,
        respectNativeOverlayInset: false,
        scrollBehavior: 'reposition',
      })
      wheelRaf = requestAnimationFrame(() => {
        const setWheel = (el: HTMLElement | null, n: number) => {
          if (!el) return
          el.scrollTop = n * WHEEL_ITEM_H
          const idx = Math.round(el.scrollTop / WHEEL_ITEM_H)
          el.querySelectorAll(`.${styles['cron-wheel-item']}`).forEach((it, i) => it.classList.toggle('is-active', i === idx))
        }
        setWheel(wheelHourRef.current, time.h)
        setWheel(wheelMinuteRef.current, time.m)
      })
    } else if (openPopup === 'tz' && tzInputRef.current && tzPanelRef.current && tzMatches.length > 0) {
      floating = autoUpdateFloating(tzInputRef.current, tzPanelRef.current, {
        placement: 'bottom',
        align: 'start',
        offset: 4,
        margin: 8,
        respectNativeOverlayInset: false,
        scrollBehavior: 'reposition',
      })
    }
    return () => {
      floating?.dispose()
      if (wheelRaf) cancelAnimationFrame(wheelRaf)
    }
  }, [openPopup, tzMatches.length])

  // Written after user scroll — wheel positions drive the trigger text.
  const settleTimeFromWheels = () => {
    const hh = wheelHourRef.current ? Math.round(wheelHourRef.current.scrollTop / WHEEL_ITEM_H) : time.h
    const mm = wheelMinuteRef.current ? Math.round(wheelMinuteRef.current.scrollTop / WHEEL_ITEM_H) : time.m
    setTime({ h: hh, m: mm })
  }

  const saveForm = async (intent?: 'run') => {
    if (saving) return
    const name = nameRef.current?.value.trim() || ''
    const prompt = promptRef.current?.value.trim() || ''
    const isCustom = freq === 'custom'
    const isOneShot = freq === 'oneshot'

    if (isOneShot && !isoDate) {
      await w().klausDialog.alert(t('cron_form_date_required'))
      return
    }

    const schedule = isCustom
      ? (customRef.current?.value.trim() || '')
      : compileSchedule({
          freq,
          hour: time.h,
          minute: time.m,
          weekday,
          monthday,
          interval: intervalRef.current?.value ?? '30',
          isoDate,
        })

    if (!schedule || !prompt) {
      await w().klausDialog.alert(t('cron_fields_required'))
      return
    }
    if (isCustom && schedule.split(/\s+/).length !== 5) {
      await w().klausDialog.alert(t('cron_form_schedule_invalid'))
      return
    }

    const now = Date.now()
    const id = editingId ?? ('task-' + now.toString(36))
    const tz = resolvedCronTaskTimezone(existing, isCustom, tzInputRef.current?.value || '')
    const model = modelValue || undefined
    const target = parseCronExecutionValue(locationValue)
    const thinking = modelValue.startsWith('cursor:') || thinkingLevelsOf(modelValue).includes(displayedThinking) ? displayedThinking : DEFAULT_THINKING_LEVEL

    setSaving(true)
    setSaveError('')
    try {
      let ownerIds = channelOwnerIds
      if (channelSelection.startsWith('dm:')) {
        const channelId = selectedCronChannelId(channelSelection, existing?.channelBinding)
        let ownerId = Object.hasOwn(ownerIds, channelId) ? ownerIds[channelId] : undefined
        if (!ownerId?.trim()) {
          try {
            const loaded = await w().klaus.settings.kv.get(`channel.${channelId}.owner_id`)
            ownerId = loaded == null ? undefined : String(loaded)
          } catch { /* Report lookup failure through the form. */ }
        }
        if (!ownerId?.trim()) throw new Error(t('cron_form_channel_load_failed'))
        ownerIds = { ...ownerIds, [channelId]: ownerId }
      }
      const channelBinding = resolveCronChannelBindingSelection(channelSelection, existing?.channelBinding, ownerIds, channelLabelOf)
      const result = await w().klaus.settings.cron.upsert({
        id,
        name: name || undefined,
        schedule,
        prompt,
        ...retainedCronTaskFields(existing),
        deleteAfterRun: isOneShot,
        timezone: tz,
        channelBinding,
        ...(!editingId ? { createdBy: 'ui' } : {}),
        executionMode,
        reuseSession: isOneShot ? false : reuseSession,
        botId: botIdValue || null,
        model: model || null,
        workdir: target.kind === 'project' ? target.root : null,
        workspaceId: target.kind === 'workspace' ? target.id : null,
        permissionPreset,
        thinking,
        notificationPolicy: notifyPolicy || 'failed_runs_only',
        createdAt: editingId ? undefined : now,
        updatedAt: now,
      })
      if (result?.ok === false || result?.error) throw new Error(result.error || t('settings_failed'))
      onSaved(intent)
    } catch (error: any) {
      const message = error?.message || t('settings_failed')
      setSaveError(message)
      w().showToast?.(message)
    } finally {
      setSaving(false)
    }
  }

  const freqItems = [
    { value: 'oneshot', label: t('cron_freq_oneshot') },
    { value: 'interval', label: t('cron_freq_interval') },
    { value: 'hourly', label: t('cron_freq_hourly') },
    { value: 'daily', label: t('cron_every_day') },
    { value: 'weekdays', label: t('cron_weekdays') },
    { value: 'weekly', label: t('cron_weekly') },
    { value: 'monthly', label: t('cron_monthly') },
    { value: 'custom', label: t('cron_freq_custom') },
  ]
  const weekdayItems = [
    { value: '1', label: t('cron_monday') },
    { value: '2', label: t('cron_tuesday') },
    { value: '3', label: t('cron_wednesday') },
    { value: '4', label: t('cron_thursday') },
    { value: '5', label: t('cron_friday') },
    { value: '6', label: t('cron_saturday') },
    { value: '0', label: t('cron_sunday') },
  ]
  // Day-of-month dropdown (1-31).
  const monthdayItems = Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))
  const permissionItems = [
    { value: 'default', label: t('perm_manual') },
    { value: 'auto', label: t('perm_auto') },
    { value: 'bypassPermissions', label: t('perm_bypass') },
  ]

  // Time picker is meaningless for interval / hourly / custom.
  const timeHidden = freq === 'interval' || freq === 'hourly' || freq === 'custom'
  const icon = (name: string): ReactNode => (
    <span style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: rawIconHtml(name) }} />
  )

  return (
    <div id="cron-modal" className={`${styles['cron-modal']} active`}>
      <div className={styles['cron-modal-backdrop']} id="cron-modal-backdrop" onClick={onClose} />
      <div className={styles['cron-modal-card']}>
        <div className={styles['cron-modal-header']}>
          <h2 id="cron-modal-title">{editingId ? t('cron_edit') : t('cron_new')}</h2>
          <button className={styles['cron-modal-close']} id="cron-modal-close" onClick={onClose}>&times;</button>
        </div>
        <div
          className={styles['cron-modal-body']}
          ref={modalBodyRef}
          // Popups are position:fixed, so they can't follow internal modal
          // scroll — close them all so they don't float off anchor.
          onScroll={() => setOpenPopup(null)}
        >
          <p className={styles['cron-modal-subtitle']}>{t('cron_subtitle')}</p>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_name')}</label>
            <input id="cron-form-name" type="text" placeholder={t('cron_form_name_placeholder')} defaultValue={existing?.name ?? ''} ref={nameRef} />
          </div>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_schedule_time')}</label>
            <div className={styles['cron-schedule-picker']}>
              {/* Primary: frequency mode */}
              <CronDd
                id="cron-form-freq" cls={styles['cron-dd-freq']} value={freq} items={freqItems}
                open={openPopup === 'freq'} onToggle={() => togglePopup('freq')}
                onPick={(v) => { setFreq(v); setOpenPopup(null) }}
              />

              {/* Secondary: only one visible at a time, driven by mode */}
              {/* oneshot: date picker */}
              <div className={styles['cron-date']} id="cron-form-date" data-value={isoDate} hidden={freq !== 'oneshot'}>
                <button type="button" className={styles['cron-date-trigger']} ref={dateTriggerRef} onClick={(e) => { e.stopPropagation(); togglePopup('date') }}>
                  <span className={styles['cron-date-text']}>{isoDate || t('cron_form_pick_date')}</span>
                  {icon('cron-date-icon')}
                </button>
                {openPopup === 'date' && createPortal(
                  <div className={styles['cron-date-popup']} ref={datePopupRef} onClick={(e) => e.stopPropagation()}>
                    <div className={styles['cron-date-header']}>
                      <button type="button" className="cron-date-nav" data-dir="-1" aria-label="Previous month" onClick={() => {
                        setDateView(v => (v.m === 0 ? { y: v.y - 1, m: 11 } : { y: v.y, m: v.m - 1 }))
                      }}>{icon('cron-date-nav-prev')}</button>
                      <span className={styles['cron-date-title']}>{`${MONTH_NAMES[dateView.m]} ${dateView.y}`}</span>
                      <button type="button" className="cron-date-nav" data-dir="1" aria-label="Next month" onClick={() => {
                        setDateView(v => (v.m === 11 ? { y: v.y + 1, m: 0 } : { y: v.y, m: v.m + 1 }))
                      }}>{icon('cron-date-nav-next')}</button>
                    </div>
                    <div className={styles['cron-date-weekdays']}>
                      {DAY_SHORT.map(d => <span key={d}>{d}</span>)}
                    </div>
                    <CalendarGrid viewY={dateView.y} viewM={dateView.m} selected={isoDate} onPick={(iso) => {
                      setIsoDate(iso)
                      const [y, m] = iso.split('-').map(Number)
                      setDateView({ y, m: m - 1 })
                      setOpenPopup(null)
                    }} />
                  </div>,
                  ensureFloatingRoot(document) ?? document.body,
                )}
              </div>

              {/* weekly: weekday dropdown */}
              <CronDd
                id="cron-form-weekday" cls={styles['cron-dd-weekday']} value={weekday} items={weekdayItems}
                hidden={freq !== 'weekly'}
                open={openPopup === 'weekday'} onToggle={() => togglePopup('weekday')}
                onPick={(v) => { setWeekday(v); setOpenPopup(null) }}
              />

              {/* monthly: day-of-month dropdown */}
              <CronDd
                id="cron-form-monthday" cls={styles['cron-dd-monthday']} value={monthday} items={monthdayItems}
                hidden={freq !== 'monthly'}
                open={openPopup === 'monthday'} onToggle={() => togglePopup('monthday')}
                onPick={(v) => { setMonthday(v); setOpenPopup(null) }}
              />

              {/* interval: number + unit */}
              <div className={styles['cron-interval']} id="cron-form-interval-wrap" hidden={freq !== 'interval'}>
                <input type="number" id="cron-form-interval" className={styles['cron-interval-input']} min={1} max={59} defaultValue={initial.interval} ref={intervalRef} />
                <span className={styles['cron-interval-unit']}>{t('cron_unit_minutes')}</span>
              </div>

              {/* custom: raw cron input (inline) */}
              <input type="text" id="cron-form-schedule" className={styles['cron-schedule-input']} placeholder="0 9 * * *" hidden={freq !== 'custom'} defaultValue={initial.custom} ref={customRef} />

              {/* Wheel-style time picker — hidden for hourly / interval / custom */}
              <div className={styles['cron-time']} id="cron-form-time" data-hour={String(time.h)} data-minute={String(time.m)} hidden={timeHidden}>
                <button type="button" className={styles['cron-time-trigger']} ref={timeTriggerRef} onClick={(e) => { e.stopPropagation(); togglePopup('time') }}>
                  <span className="cron-time-text">{`${pad2(time.h)}:${pad2(time.m)}`}</span>
                  {icon('cron-time-icon')}
                </button>
                {openPopup === 'time' && createPortal(
                  <div className={styles['cron-time-popup']} ref={timePopupRef} onClick={(e) => e.stopPropagation()}>
                    <div className={styles['cron-time-band']} aria-hidden="true" />
                    <Wheel kind="hour" values={HOUR_VALUES} wheelRef={wheelHourRef} onSettle={settleTimeFromWheels} />
                    <Wheel kind="minute" values={MINUTE_VALUES} wheelRef={wheelMinuteRef} onSettle={settleTimeFromWheels} />
                  </div>,
                  ensureFloatingRoot(document) ?? document.body,
                )}
              </div>
            </div>

            {/* Timezone row, only when custom */}
            <div className={styles['cron-tz-row']} id="cron-form-tz-row" hidden={freq !== 'custom'}>
              <label>{t('cron_form_timezone')}</label>
              <div className={`${styles['cron-tz']}${openPopup === 'tz' ? ' open' : ''}`} id="cron-form-tz">
                <input
                  type="text" id="cron-form-timezone" className={styles['cron-tz-input']} placeholder="Asia/Shanghai"
                  autoComplete="off" spellCheck={false} defaultValue={existing?.timezone ?? ''} ref={tzInputRef}
                  onFocus={() => { if (tzMatches.length) setOpenPopup('tz') }}
                  onInput={(e) => {
                    setTzQuery((e.target as HTMLInputElement).value)
                    setOpenPopup('tz')
                  }}
                  onBlur={() => setTimeout(() => setOpenPopup(prev => (prev === 'tz' ? null : prev)), 120)}
                  onClick={(e) => e.stopPropagation()}
                />
                {openPopup === 'tz' && tzMatches.length > 0 && createPortal(
                  <div
                    className={styles['cron-tz-panel']} role="listbox" ref={tzPanelRef}
                    onMouseDown={(e) => {
                      // mousedown (not click) so blur doesn't fire first and close the panel.
                      const item = (e.target as Element).closest(`.${styles['cron-tz-item']}`) as HTMLElement | null
                      if (!item) return
                      e.preventDefault()
                      if (tzInputRef.current) tzInputRef.current.value = item.dataset.value || ''
                      setOpenPopup(null)
                    }}
                  >
                    {tzMatches.map(z => (
                      <button type="button" className={styles['cron-tz-item']} data-value={z} role="option" key={z}>{z}</button>
                    ))}
                  </div>,
                  ensureFloatingRoot(document) ?? document.body,
                )}
              </div>
            </div>

            <p className={styles['cron-form-hint']} id="cron-form-schedule-hint" hidden={freq !== 'custom'}>{t('cron_form_schedule_hint')}</p>
          </div>

          {(botsSnap.bots.length > 0 || !!botIdValue) && (
            <div className={styles['cron-form-row']}>
              <label>{t('cron_form_bot_label')}</label>
              <CronDd
                id="cron-form-bot" cls={styles['cron-dd-permission']} value={botIdValue}
                items={botItems}
                open={openPopup === 'bot'} onToggle={() => togglePopup('bot')}
                onPick={(value) => { setBotIdValue(value); setOpenPopup(null) }}
              />
              <p className={styles['cron-form-hint']}>{t('cron_form_bot_hint')}</p>
            </div>
          )}

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_project')}</label>
            <CronDd
              id="cron-form-location" cls={`${styles['cron-dd-project']} ${styles['cron-dd-target']}`} value={locationValue}
              items={locationItems}
              open={openPopup === 'location'} onToggle={() => togglePopup('location')}
              onPick={(v) => { setLocationValue(v); setOpenPopup(null) }}
            />
            <p className={styles['cron-form-hint']}>
              {workspaceLoadFailed ? t('cron_form_workspace_load_failed') : t('cron_form_project_hint')}
            </p>
          </div>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_execution_mode')}</label>
            <CronDd
              id="cron-form-execution-mode" cls={styles['cron-dd-permission']} value={executionMode}
              items={CRON_EXECUTION_MODES.map(value => ({ value, label: t(`cron_form_execution_mode_${value}`) }))}
              open={openPopup === 'executionMode'} onToggle={() => togglePopup('executionMode')}
              onPick={(value) => { setExecutionMode(cronExecutionMode(value)); setOpenPopup(null) }}
            />
            <p className={styles['cron-form-hint']}>{t('cron_form_execution_mode_hint')}</p>
          </div>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_permission')}</label>
            <CronDd
              id="cron-form-permission" cls={styles['cron-dd-permission']} value={permissionPreset}
              items={permissionItems}
              open={openPopup === 'permission'} onToggle={() => togglePopup('permission')}
              onPick={(v) => { setPermissionPreset(cronPermissionPreset(v)); setOpenPopup(null) }}
            />
            <p className={styles['cron-form-hint']}>{t('cron_form_permission_hint')}</p>
          </div>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_channel')}</label>
            <CronDd
              id="cron-form-channel" cls={styles['cron-dd-permission']} value={channelSelection} items={channelOptions}
              open={openPopup === 'channel'} onToggle={() => togglePopup('channel')}
              onPick={(value) => { userTouchedChannelRef.current = true; setChannelSelection(value); setOpenPopup(null) }}
            />
            <p className={`${styles['cron-form-hint']}${channelHint.warning || qqWarning ? ' is-warning' : ''}`} id="cron-form-channel-hint">
              {channelHint.warning ? channelHint.text : qqWarning ? t('cron_form_channel_qq_warning') : channelHint.text || t('cron_form_channel_hint')}
              {channelHint.warning ? <> <button type="button" className="btn-xs" onClick={() => setChannelReloadSequence(value => value + 1)}>{t('cron_retry')}</button></> : null}
            </p>
          </div>

          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_prompt_label')}</label>
            <textarea id="cron-form-prompt" rows={5} placeholder={t('cron_form_prompt_placeholder')} defaultValue={existing?.prompt ?? ''} ref={promptRef} />
          </div>

          {/* Two-level model pick like the composer: source, then that source's
              catalog, then the reasoning level. The pick is frozen onto each
              run conversation; empty model = the app's remembered default. */}
          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_model')}</label>
            <div className={styles['cron-model-row']}>
              <CronDd
                id="cron-form-source" cls={styles['cron-dd-source']} value={activeSource}
                items={sourceItems}
                hidden={!sourceItems.length}
                open={openPopup === 'source'} onToggle={() => togglePopup('source')}
                onPick={(v) => {
                  setSourceValue(v)
                  // A pick from another source cannot survive the switch; the
                  // catalog below now belongs to the newly picked source.
                  setModelValue(prev => (sourcePrefixOf(prev) === v ? prev : ''))
                  setOpenPopup(null)
                }}
              />
              <CronDd
                id="cron-form-model" cls={styles['cron-dd-model']} value={modelValue}
                items={[{ value: '', label: t('cron_form_model_default') }, ...modelOptionsForValue(modelOptions, modelValue).map(option => ({ value: option.value, label: option.label }))]}
                hidden={!modelOptions.length}
                open={openPopup === 'model'} onToggle={() => togglePopup('model')}
                onPick={(v) => {
                  setModelValue(v)
                  if (!thinkingLevelsOf(v).includes(thinkingValue)) setThinkingValue(DEFAULT_THINKING_LEVEL)
                  setOpenPopup(null)
                }}
              />
              <CronDd
                id="cron-form-thinking" cls={styles['cron-dd-thinking']} value={displayedThinking}
                hidden={!thinkingLevelsOf(modelValue).length}
                items={cronThinkingItems(modelOptions, modelValue, t)}
                open={openPopup === 'thinking'} onToggle={() => togglePopup('thinking')}
                onPick={(v) => {
                  const selection = cronThinkingSelection(modelOptions, modelValue, v)
                  if (selection) { setThinkingValue(selection.thinking); setModelValue(selection.model) }
                  setOpenPopup(null)
                }}
              />
            </div>
            <p className={styles['cron-form-hint']}>{t('cron_form_model_hint')}</p>
          </div>

          {freq !== 'oneshot' && (
            <div className={styles['cron-form-row']}>
              <label>{t('cron_form_reuse_session')}</label>
              <div
                className={`${styles['cron-notify-toggle']}${reuseSession ? ' on' : ''}`}
                id="cron-form-reuse-session"
                role="switch"
                tabIndex={0}
                aria-checked={reuseSession}
                onClick={() => setReuseSession(value => !value)}
                onKeyDown={(event) => {
                  if (event.key === ' ' || event.key === 'Enter') {
                    event.preventDefault()
                    setReuseSession(value => !value)
                  }
                }}
              >
                <span className={styles['cron-notify-track']}><span className={styles['cron-notify-thumb']} /></span>
                <span className={styles['cron-notify-label']}>{t('cron_form_reuse_session_toggle')}</span>
              </div>
              <p className={styles['cron-form-hint']}>{t('cron_form_reuse_session_hint')}</p>
            </div>
          )}

          {/* Per-task notification policy. Default = notify on
              failures only; the toggle opts into a banner for every run. */}
          <div className={styles['cron-form-row']}>
            <label>{t('cron_form_notify')}</label>
            <div className={`${styles['cron-notify-toggle']}${notifyPolicy === 'all_runs' ? ' on' : ''}`} id="cron-form-notify" role="switch" aria-checked={notifyPolicy === 'all_runs'}
              onClick={() => setNotifyPolicy(p => (p === 'all_runs' ? '' : 'all_runs'))}>
              <span className={styles['cron-notify-track']}><span className={styles['cron-notify-thumb']} /></span>
              <span className={styles['cron-notify-label']}>{t('cron_form_notify_all_runs')}</span>
            </div>
            <p className={styles['cron-form-hint']}>{t('cron_form_notify_hint')}</p>
          </div>
        </div>
        <div className={styles['cron-modal-footer']}>
          {saveError ? <span role="alert" className={styles['cron-form-save-error']}>{saveError}</span> : null}
          <button className="btn-secondary" id="cron-form-cancel" disabled={saving} onClick={onClose}>{t('cancel')}</button>
          {!editingId && (
            <button className="btn-secondary" id="cron-form-save-run" disabled={saving} onClick={() => { void saveForm('run') }}>{t('cron_save_run_now')}</button>
          )}
          <button className="btn-primary" id="cron-form-save" disabled={saving} onClick={() => { void saveForm() }}>{t('save')}</button>
        </div>
      </div>
    </div>
  )
}
