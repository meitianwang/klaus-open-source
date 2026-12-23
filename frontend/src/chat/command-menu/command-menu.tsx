// Global command menu: the panel behind the header search button and ⌘K.
//
// State machine:
//   - root without chat-search intent: unified placeholder; empty query lists
//     "Recent chats" (max 7 rows), saved "Workspaces & projects" (max 6 rows),
//     and "Quick actions"; typing fuzzy-matches across all three groups;
//   - root WITH chat-search intent (the titlebar search button): chat
//     placeholder, a "Chats" group whose empty-query fallback is pinned then
//     recent chats, plus saved "Workspaces & projects" and "Quick actions";
//   - sub-views (`files`, `model`, `thinking`, `theme`): secondary lists inside
//     the same dialog with live filtering and `Escape` returning to `root`.
// Fuzzy matching and ranking come from ./matcher, never a plain substring filter.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../components/Icon'
import { useT } from '../../i18n'
import { useCommandMenuExtText } from '../../i18n/command-menu-ext-messages'
import type { MainModelPaletteSnapshot } from '../composer/model-select'
import { WorkspaceFileSearchSession } from '../composer/workspace-file-search-session'
import { matchFragments } from './matcher'
import {
  LOCATIONS_EMPTY_LIMIT,
  LOCATIONS_SEARCH_LIMIT,
  QUICK_ACTION_IDS,
  RECENT_GROUP_LIMIT,
  chatSearchPlan,
  filterCommands,
  filterOptions,
  flattenRows,
  isImportQuery,
  isSubViewMode,
  rankLocations,
  rankSessions,
  splitSessionGroups,
  type CommandMenuCommand,
  type CommandMenuLocation,
  type CommandMenuMode,
  type CommandMenuOption,
  type CommandMenuRow,
  type CommandMenuSection,
  type CommandMenuSession,
  type FileSearchResult,
} from './model'
import {
  buildQuickActionCommands,
  currentThemeChoice,
  readModelPaletteOptions,
  readModelPaletteSnapshot,
  readThemePaletteOptions,
  readThinkingPaletteOptions,
  type ThemeChoice,
} from './providers'
import styles from './command-menu.module.css'

export interface CommandMenuDeps {
  sessions(): CommandMenuSession[]
  locations?(): CommandMenuLocation[]
  switchSession(id: string): void
  openLocation?(location: CommandMenuLocation): void
  newChat(): void
  openFolder(): void
  openFile(path: string): void
  modelSnapshot?(): MainModelPaletteSnapshot | null
  selectModel?(value: string): void
  selectThinkingLevel?(level: string): void
  themeChoice?(): ThemeChoice
  selectTheme?(choice: ThemeChoice): void
  keybindingActions?(): Record<string, (() => void) | undefined> | undefined
}

interface Props {
  open: boolean
  mode: CommandMenuMode
  chatSearchIntent: boolean
  query: string
  highlighted: number | null
  deps: CommandMenuDeps
  onQueryChange(query: string): void
  onModeChange(mode: CommandMenuMode): void
  onHighlightedChange(index: number | null): void
  onRowsChange?(rows: CommandMenuRow[]): void
  onClose(): void
}

function HighlightedTitle({ title, query }: { title: string; query: string }) {
  const fragments = useMemo(() => matchFragments(title, query), [title, query])
  if (!fragments || query.trim().length === 0) return <>{title}</>
  const parts: { text: string; hit: boolean }[] = []
  let cursor = 0
  for (const fragment of fragments) {
    if (fragment.startOffset > cursor) parts.push({ text: title.slice(cursor, fragment.startOffset), hit: false })
    parts.push({ text: title.slice(fragment.startOffset, fragment.endOffset), hit: true })
    cursor = fragment.endOffset
  }
  if (cursor < title.length) parts.push({ text: title.slice(cursor), hit: false })
  return (
    <>
      {parts.map((part, index) => part.hit
        ? <span key={index} className={styles['cm-hit']}>{part.text}</span>
        : <span key={index}>{part.text}</span>)}
    </>
  )
}

export function CommandMenu({
  open, mode, chatSearchIntent, query, highlighted, deps,
  onQueryChange, onModeChange, onHighlightedChange, onRowsChange, onClose,
}: Props) {
  const t = useT()
  const te = useCommandMenuExtText()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [fileResults, setFileResults] = useState<FileSearchResult[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const fileSessionRef = useRef<WorkspaceFileSearchSession | null>(null)

  const sessions = useMemo(() => (open ? deps.sessions() : []), [open, deps, query])
  const locations = useMemo(() => (open ? (deps.locations?.() ?? []) : []), [open, deps, query])
  const modelSnapshot = useMemo(
    () => (open ? (deps.modelSnapshot ? deps.modelSnapshot() : readModelPaletteSnapshot()) : null),
    [open, deps, mode, query],
  )
  const themeChoice = useMemo<ThemeChoice>(
    () => (open ? (deps.themeChoice ? deps.themeChoice() : currentThemeChoice()) : 'system'),
    [open, deps, mode, query],
  )

  const trimmed = query.trim()
  const plan = chatSearchPlan(mode, chatSearchIntent, query)
  const searching = plan !== null && trimmed.length > 0

  const ranked = useMemo(
    () => rankSessions(sessions, mode === 'root' ? query : '', plan?.maxResults ?? sessions.length),
    [sessions, query, mode, plan?.maxResults],
  )

  const rankedLocations = useMemo(() => {
    if (mode !== 'root') return []
    const limit = trimmed.length > 0 ? LOCATIONS_SEARCH_LIMIT : LOCATIONS_EMPTY_LIMIT
    return rankLocations(locations, query, limit)
  }, [locations, mode, query, trimmed])

  const enterSubView = useCallback((nextMode: CommandMenuMode) => {
    onModeChange(nextMode)
    onQueryChange('')
  }, [onModeChange, onQueryChange])

  const returnToRoot = useCallback(() => {
    onModeChange('root')
    onQueryChange('')
  }, [onModeChange, onQueryChange])

  const commands = useMemo<CommandMenuCommand[]>(() => {
    if (mode !== 'root') return []
    const canSwitchTheme = Boolean(deps.selectTheme || (typeof window !== 'undefined' && typeof (window as any).setAppearanceThemeChoice === 'function'))
    const all = buildQuickActionCommands({
      newChat: () => deps.newChat(),
      openFolder: () => deps.openFolder(),
      enterMode: enterSubView,
      modelSnapshot,
      themeChoice,
      keybindingActions: deps.keybindingActions?.(),
      canSwitchTheme,
    })
    if (isImportQuery(query, false)) return []
    return filterCommands(all, trimmed.length > 0 ? query : '')
  }, [mode, query, trimmed, deps, enterSubView, modelSnapshot, themeChoice])

  const quickActions = useMemo(
    () => commands.filter(command => QUICK_ACTION_IDS.includes(command.id)),
    [commands],
  )

  const subViewOptions = useMemo<CommandMenuOption[]>(() => {
    if (!open) return []
    if (mode === 'model') {
      const select = (value: string) => { deps.selectModel?.(value) }
      const raw = deps.modelSnapshot
        ? (modelSnapshot && !modelSnapshot.disabled && !modelSnapshot.loading
          ? modelSnapshot.models.map(item => ({
            id: item.value,
            label: item.label,
            description: !item.available
              ? (item.reason || te('cm_unavailable_tag'))
              : item.active
                ? te('cm_current_tag')
                : item.description,
            keywords: [item.value, item.description ?? ''].filter(Boolean),
            icon: 'sparkle',
            active: item.active,
            disabled: !item.available,
            select: () => { if (item.available) select(item.value) },
          }))
          : [])
        : readModelPaletteOptions(select)
      return filterOptions(raw, query)
    }
    if (mode === 'thinking') {
      const select = (level: string) => { deps.selectThinkingLevel?.(level) }
      const raw = deps.modelSnapshot
        ? (modelSnapshot && !modelSnapshot.disabled && !modelSnapshot.loading
          ? modelSnapshot.thinkingLevels.map(level => ({
            id: level.value,
            label: level.label,
            description: level.active ? te('cm_current_tag') : undefined,
            keywords: [level.value, level.label],
            icon: 'plan',
            active: level.active,
            select: () => select(level.value),
          }))
          : [])
        : readThinkingPaletteOptions(select)
      return filterOptions(raw, query)
    }
    if (mode === 'theme') {
      const select = (choice: ThemeChoice) => { deps.selectTheme?.(choice) }
      const entries: Array<{ id: ThemeChoice; label: string; desc: string; icon: string; keywords: string[] }> = [
        { id: 'system', label: te('cm_theme_system'), desc: te('cm_theme_system_desc'), icon: 'chat-theme-choice-2', keywords: ['system', 'auto', 'theme', '系统', '自动'] },
        { id: 'light', label: te('cm_theme_light'), desc: te('cm_theme_light_desc'), icon: 'chat-theme-choice-3', keywords: ['light', 'day', 'theme', '浅色', '明亮'] },
        { id: 'dark', label: te('cm_theme_dark'), desc: te('cm_theme_dark_desc'), icon: 'chat-theme-choice', keywords: ['dark', 'night', 'theme', '深色', '暗色'] },
      ]
      const raw: CommandMenuOption[] = deps.themeChoice
        ? entries.map(entry => ({
          id: entry.id,
          label: entry.label,
          description: themeChoice === entry.id ? te('cm_current_tag') : entry.desc,
          keywords: entry.keywords,
          icon: entry.icon,
          active: themeChoice === entry.id,
          select: () => select(entry.id),
        }))
        : readThemePaletteOptions(select)
      return filterOptions(raw, query)
    }
    return []
  }, [open, mode, query, deps, modelSnapshot, themeChoice, te])

  // Files mode: drive a persistent workspace search session, exactly like the
  // composer @-menu's file group. The tree is walked once when files mode is
  // entered; each keystroke only re-ranks that snapshot.
  useEffect(() => {
    if (!open || mode !== 'files') {
      const previous = fileSessionRef.current
      fileSessionRef.current = null
      setFileResults([])
      setFilesLoading(false)
      if (previous) void previous.close()
      return
    }
    if (fileSessionRef.current) return
    const engine = (window as any).klaus?.engine
    if (!engine) return
    const sessionId = (window as any).currentSessionId ?? null
    const session = new WorkspaceFileSearchSession(engine, sessionId)
    fileSessionRef.current = session
    return () => {
      if (fileSessionRef.current === session) fileSessionRef.current = null
      void session.close()
    }
  }, [open, mode])

  useEffect(() => {
    const session = fileSessionRef.current
    if (!open || mode !== 'files' || !session || trimmed.length === 0) { setFileResults([]); setFilesLoading(false); return }
    let cancelled = false
    setFilesLoading(true)
    session.search(trimmed, 40)
      .then((hits) => {
        if (cancelled) return
        setFileResults(hits.map((hit) => ({ path: String(hit.rel ?? ''), name: String(hit.name ?? hit.rel ?? '') })))
      })
      .catch(() => { if (!cancelled) setFileResults([]) })
      .finally(() => { if (!cancelled) setFilesLoading(false) })
    return () => { cancelled = true }
  }, [open, mode, trimmed])

  const sections = useMemo<CommandMenuSection[]>(() => {
    const out: CommandMenuSection[] = []
    if (mode === 'files') {
      out.push({ key: 'files', label: null, loading: filesLoading, rows: fileResults.map(file => ({ kind: 'file', file })) })
      return out
    }
    if (mode === 'model' || mode === 'thinking' || mode === 'theme') {
      if (subViewOptions.length > 0) {
        out.push({
          key: mode,
          label: null,
          rows: subViewOptions.map(option => ({ kind: 'option' as const, option })),
        })
      }
      return out
    }
    // Chats group: present whenever the search plan exists — always in
    // chat-search intent, from two typed characters in plain root mode.
    if (plan !== null) {
      const groups = splitSessionGroups(ranked)
      const chatRows: CommandMenuRow[] = [
        ...groups.pinned.map(r => ({ kind: 'session' as const, session: r.session, fragments: r.fragments })),
        ...groups.recent.map(r => ({ kind: 'session' as const, session: r.session, fragments: r.fragments })),
      ]
      if (chatRows.length > 0 || trimmed.length === 0) {
        out.push({ key: 'chats', label: t('command_menu_chats_group'), loading: searching || undefined, rows: chatRows })
      }
    } else if (trimmed.length === 0 && !chatSearchIntent) {
      // Plain root, empty query: recent chats capped at seven.
      const recent = rankSessions(sessions.filter(session => !session.pinned), '', RECENT_GROUP_LIMIT)
      if (recent.length > 0) {
        out.push({
          key: 'recent',
          label: t('command_menu_recent_group'),
          rows: recent.map(r => ({ kind: 'session' as const, session: r.session, fragments: null })),
        })
      }
    }
    // Saved workspaces & projects group: searchable in both unified and chat-search modes.
    if (rankedLocations.length > 0) {
      out.push({
        key: 'locations',
        label: te('cm_group_locations'),
        rows: rankedLocations.map(r => ({ kind: 'location' as const, location: r.location, fragments: r.fragments })),
      })
    }
    // Quick actions: always listed, filtered by the query like every other group.
    if (quickActions.length > 0) {
      out.push({
        key: 'suggested',
        label: t('command_menu_suggested_group'),
        rows: quickActions.map(command => ({ kind: 'command' as const, command })),
      })
    }
    return out
  }, [mode, trimmed, chatSearchIntent, ranked, rankedLocations, sessions, quickActions, subViewOptions, plan, searching, fileResults, filesLoading, t, te])

  const rows = useMemo(() => flattenRows(sections), [sections])

  useEffect(() => { onRowsChange?.(rows) }, [rows, onRowsChange])

  useEffect(() => {
    onHighlightedChange(rows.length > 0 ? Math.min(highlighted ?? 0, rows.length - 1) : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length, open, mode, chatSearchIntent])

  useEffect(() => {
    if (open) requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select() })
  }, [open, mode, chatSearchIntent])

  useEffect(() => {
    if (highlighted == null || !listRef.current) return
    listRef.current.querySelector<HTMLElement>(`[data-cm-row="${highlighted}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [highlighted, rows])

  const selectRow = useCallback((row: CommandMenuRow) => {
    if (row.kind === 'session') {
      onClose()
      deps.switchSession(row.session.id)
      return
    }
    if (row.kind === 'location') {
      onClose()
      deps.openLocation?.(row.location)
      return
    }
    if (row.kind === 'command') {
      if (row.command.opensSubView || row.command.id === 'searchFiles') {
        row.command.run()
      } else {
        onClose()
        row.command.run()
      }
      return
    }
    if (row.kind === 'option') {
      if (row.option.disabled) return
      onClose()
      row.option.select()
      return
    }
    onClose()
    deps.openFile(row.file.path)
  }, [deps, onClose])

  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    // While an input method composition is active, Enter, Escape and arrows belong to the IME.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (isSubViewMode(mode)) returnToRoot()
      else onClose()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length === 0) return
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const current = highlighted ?? -1
      onHighlightedChange((current + delta + rows.length) % rows.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const row = highlighted != null ? rows[highlighted] : null
      if (row) selectRow(row)
    }
  }, [mode, rows, highlighted, returnToRoot, onClose, onHighlightedChange, selectRow])

  if (!open) return null

  const subViewHeaderTitle = mode === 'files'
    ? t('command_menu_search_files')
    : mode === 'model'
      ? te('cm_group_models')
      : mode === 'thinking'
        ? te('cm_group_thinking')
        : mode === 'theme'
          ? te('cm_group_theme')
          : null

  const placeholder = mode === 'files'
    ? t('command_menu_file_placeholder')
    : mode === 'model'
      ? te('cm_placeholder_model')
      : mode === 'thinking'
        ? te('cm_placeholder_thinking')
        : mode === 'theme'
          ? te('cm_placeholder_theme')
          : chatSearchIntent
            ? t('command_menu_chat_placeholder')
            : t('command_menu_unified_placeholder')

  const showEmpty = rows.length === 0 && !filesLoading
  const emptyText = mode === 'model'
    ? (trimmed ? t('command_menu_no_results') : te('cm_empty_models'))
    : mode === 'thinking'
      ? (trimmed ? t('command_menu_no_results') : te('cm_empty_thinking'))
      : mode === 'root' && sessions.length === 0 && locations.length === 0 && quickActions.length === 0
        ? t('command_menu_no_chats')
        : t('command_menu_no_results')

  return createPortal(
    <div className={styles['cm-overlay']} onPointerDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={styles['cm-dialog']}
        role="dialog"
        aria-modal="true"
        aria-label={t('command_menu_title')}
        data-cm-mode={mode}
        onKeyDown={onKeyDown}
      >
        {subViewHeaderTitle ? (
          <div className={styles['cm-subview-bar']}>
            <button
              type="button"
              className={styles['cm-subview-back']}
              aria-label={te('cm_back_aria')}
              onClick={returnToRoot}
            >
              <Icon name="back" size={14} />
            </button>
            <span className={styles['cm-subview-title']}>{subViewHeaderTitle}</span>
            <span className={styles['cm-subview-hint']}>{te('cm_esc_back_hint')}</span>
          </div>
        ) : null}
        <input
          ref={inputRef}
          className={styles['cm-input']}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="command-menu-list"
          aria-autocomplete="list"
          placeholder={placeholder}
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={event => { onQueryChange(event.target.value); onHighlightedChange(0) }}
        />
        <div ref={listRef} id="command-menu-list" className={styles['cm-list']} role="listbox">
          {sections.map(section => (
            <section key={section.key} className={styles['cm-section']}>
              {section.label !== null && (
                <div className={styles['cm-section-label']}>
                  <span>{section.label}</span>
                  {section.loading ? <span className={styles['cm-spinner']} aria-hidden="true" /> : null}
                </div>
              )}
              {section.rows.map(row => {
                const index = rows.indexOf(row)
                const active = index === highlighted
                const rowClass = `${styles['cm-row']}${active ? ` ${styles['cm-row-active']}` : ''}`
                if (row.kind === 'session') {
                  return (
                    <button
                      key={`s-${row.session.id}`}
                      type="button"
                      data-cm-row={index}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.session.title} query={mode === 'root' ? query : ''} />
                      </span>
                      {row.session.projectLabel ? <span className={styles['cm-row-desc']}>{row.session.projectLabel}</span> : null}
                    </button>
                  )
                }
                if (row.kind === 'location') {
                  const isWorkspace = row.location.kind === 'workspace'
                  const badge = isWorkspace ? te('cm_badge_workspace') : te('cm_badge_project')
                  const rootDetail = isWorkspace && row.location.roots.length > 0
                    ? te(row.location.roots.length === 1 ? 'cm_workspace_folders_one' : 'cm_workspace_folders_many', { count: row.location.roots.length })
                    : ''
                  const desc = isWorkspace
                    ? (row.location.pathSummary ? `${rootDetail} · ${row.location.pathSummary}` : rootDetail)
                    : row.location.pathSummary
                  return (
                    <button
                      key={`l-${row.location.key}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-location-kind={row.location.kind}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-icon']}>
                        <Icon name={isWorkspace ? 'project-sb-workspace' : 'folder'} size={16} />
                      </span>
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.location.name} query={query} />
                      </span>
                      <span className={`${styles['cm-kind-badge']}${isWorkspace ? ` ${styles['cm-kind-badge-workspace']}` : ''}`}>
                        {badge}
                      </span>
                      {desc ? <span className={styles['cm-row-desc']}>{desc}</span> : null}
                    </button>
                  )
                }
                if (row.kind === 'command') {
                  return (
                    <button
                      key={`c-${row.command.id}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-command={row.command.id}
                      className={rowClass}
                      role="option"
                      aria-selected={active}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      <span className={styles['cm-row-icon']}><Icon name={row.command.icon} size={16} /></span>
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.command.title} query={query} />
                      </span>
                      {row.command.subtitle ? <span className={styles['cm-row-desc']}>{row.command.subtitle}</span> : null}
                      {row.command.opensSubView ? (
                        <span className={styles['cm-row-chevron']} aria-hidden="true">
                          <Icon name="chevron-right" size={14} />
                        </span>
                      ) : null}
                    </button>
                  )
                }
                if (row.kind === 'option') {
                  const optionClass = `${rowClass}${row.option.disabled ? ` ${styles['cm-row-disabled']}` : ''}`
                  return (
                    <button
                      key={`o-${row.option.id}`}
                      type="button"
                      data-cm-row={index}
                      data-cm-option={row.option.id}
                      className={optionClass}
                      role="option"
                      aria-selected={active}
                      aria-disabled={row.option.disabled || undefined}
                      onPointerMove={() => onHighlightedChange(index)}
                      onClick={() => selectRow(row)}
                    >
                      {row.option.icon ? (
                        <span className={styles['cm-row-icon']}><Icon name={row.option.icon} size={16} /></span>
                      ) : null}
                      <span className={styles['cm-row-title']}>
                        <HighlightedTitle title={row.option.label} query={query} />
                      </span>
                      {row.option.description ? <span className={styles['cm-row-desc']}>{row.option.description}</span> : null}
                      {row.option.active ? (
                        <span className={styles['cm-row-check']} aria-hidden="true">
                          <Icon name="check" size={14} />
                        </span>
                      ) : null}
                    </button>
                  )
                }
                return (
                  <button
                    key={`f-${row.file.path}`}
                    type="button"
                    data-cm-row={index}
                    className={rowClass}
                    role="option"
                    aria-selected={active}
                    onPointerMove={() => onHighlightedChange(index)}
                    onClick={() => selectRow(row)}
                  >
                    <span className={styles['cm-row-icon']}><Icon name="workspace-file" size={16} /></span>
                    <span className={styles['cm-row-title']}>
                      <HighlightedTitle title={row.file.name} query={query} />
                    </span>
                    <span className={styles['cm-row-desc']}>{row.file.path}</span>
                  </button>
                )
              })}
            </section>
          ))}
          {showEmpty && (
            <div className={styles['cm-empty']}>{emptyText}</div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
