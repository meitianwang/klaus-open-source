// Unified task sidebar: Pinned, Channels, Projects, and Recent share one
// session model and one row implementation. Automation executions are ordinary
// sessions with a source marker; their definitions and history stay in Scheduled.
import { createRoot } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { useStore } from 'zustand'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { rawIconHtml } from '../../components/Icon'
import { RawHtml } from '../../components/RawHtml'
import { escapeHtml } from '../transcript/factories'
import { SIDEBAR_SECTION_KEYS, type AnySidebarSectionKey, type CollapsedBadge, type DeviceSectionKey, type SidebarSectionKey } from './collapse'
import type { SidebarSortMode } from './sort'
import type { RecentPaginationMode, SidebarOrganizeMode } from './organize'
import { MarqueeText } from './marquee-text'
import { InlineRenameInput, useInlineRenameForRow } from './inline-rename'
import type { SessionWaitingKind } from './attention'
import { dropPlacement, dropTargetFrom, moveBefore } from './project-order'
import { ProjectDropIndicator, ProjectReorderList, useProjectGroupDrag, useProjectReorder } from './project-reorder'
import styles from './sidebar.module.css'

const tt = (key: string): string => (window as any).tt?.(key) || ''

export interface SessionRowSpec {
  id: string
  /** Stable React key kept across pending-to-real session promotion so the row DOM and spinner never remount. */
  renderKey?: string
  active: boolean
  working: boolean
  completeUnread: boolean
  leadState: 'working' | 'failed' | 'unread' | 'read'
  title: string
  channelLabel: string | null
  worktreeTitle: string | null
  automationLabel: string | null
  pinned: boolean
  draft: boolean
  branchIconHtml: string
  /** Which kind of wait is parked: approval vs user input. Drives the row's
   *  status chip and the Needs-input pill's snooze affordance. */
  waitingKind: SessionWaitingKind | null
  /** Requests parked on this row; >0 makes it a waiting row. */
  waitingCount: number
  /** Snooze deadline (epoch ms) for the Needs-input pill's countdown fill; a
   *  pill without a deadline renders as a static label like Awaiting approval. */
  snoozeDeadlineMs: number | null
  /** Snooze is available only on Needs-input rows. */
  snoozeRequestId: string | null
  /** Completed-but-unseen turns; the badge caps at 99. */
  unreadCount: number
  /** A friend message that awaits the user's reply parks a static pill. */
  friendAwaiting?: boolean
  /** Remote computer label shown on ungrouped rows (`Pinned` and `Recent`). */
  remoteHostName?: string | null
  remoteHostStatus?: string | null
}

/** A thread row inside a project group. Rows inside a project group carry no
 *  timestamp; neither do the flat sections, so the two paths read the same. */
export type ProjectThreadRowSpec = SessionRowSpec

export interface ProjectRowSpec {
  key: string
  name: string
  workdir: string
  ssh: boolean
  isWorkspace?: boolean
  /** A friend folder: grouped by friendship, no project menu and no new-chat. */
  isFriend?: boolean
  workspaceId?: string | null
  /** Remote host metadata for remote projects/workspaces or connection groups. */
  remoteHostId?: string | null
  remoteHostName?: string | null
  remoteHostStatus?: string | null
  /** Present when organized by connection (`conn:local` or `conn:host:<id>`). */
  connectionKind?: 'local' | 'remote'
  active: boolean
  expanded: boolean
  justOpened: boolean
  closing: boolean
  /** Friend groups only: requests this computer still owes a decision plus
   *  conversations holding unread friend messages; painted as a number at the
   *  row's trailing edge, folded or not. */
  pendingCount?: number
  /** Aggregate status while the group is folded: spinner when something inside
   *  runs, dot when something waits/is unread, else null. */
  collapsedBadge: CollapsedBadge
  threads: null | {
    rows: ProjectThreadRowSpec[]
    /** Rows remain beyond the pagination window. */
    more: boolean
  }
}

/** One sidebar section: rows plus its own collapse state and folded badge. */
export interface SidebarSectionSpec<T> {
  rows: T[]
  collapsed: boolean
  collapsedBadge: CollapsedBadge
}

/** The Projects section adds drag-reorder state: the order is the user's own
 *  arrangement, and a commit is optimistic, so the indicator stays painted until
 *  the host confirms (or rolls back) the write. Optional because a snapshot
 *  built before a reorder ever happened simply has nothing in flight. */
export interface ProjectsSectionSpec extends SidebarSectionSpec<ProjectRowSpec> {
  /** A reorder commit is in flight. */
  reorderPending?: boolean
  /** Additional project folders exist beyond the collapsed preview cap. */
  more?: boolean
  /** True when the folder list was expanded and can collapse back to preview. */
  canShowLess?: boolean
  /** Hidden when `organizeMode === 'list'`. */
  hidden?: boolean
}

export interface RecentSectionSpec extends SidebarSectionSpec<SessionRowSpec> {
  /** Additional conversations remain beyond the active window. */
  more?: boolean
  /** True when button pagination expanded the list and can collapse back. */
  canShowLess?: boolean
  /** `infiniteScroll` at the sidebar tail; `button` when another section sits below. */
  paginationMode?: RecentPaginationMode
  /** Keep the section header mounted even with 0 rows (used in `list` mode). */
  keepVisibleWhenEmpty?: boolean
}

export interface RemoteDeviceSectionSpec {
  hostId: string
  sectionKey: DeviceSectionKey
  name: string
  status: string
  collapsed: boolean
  collapsedBadge: CollapsedBadge
  pinnedRows: SessionRowSpec[]
  projectRows: ProjectRowSpec[]
  recentRows: SessionRowSpec[]
}

export interface SidebarSnapshot {
  pinned: SidebarSectionSpec<SessionRowSpec>
  channels: SidebarSectionSpec<SessionRowSpec>
  projects: ProjectsSectionSpec
  recent: RecentSectionSpec
  /** Active sidebar grouping mode (`project` | `connection` | `list`). */
  organizeMode?: SidebarOrganizeMode
  /** Persisted top-level section order. */
  sectionOrder?: SidebarSectionKey[]
  /** Connected remote computers rendered as independent foldable device sections (legacy fallback). */
  remoteDevices?: RemoteDeviceSectionSpec[]
  /** Active ordering; drives the sort action's aria-label so
   *  React re-renders own every attribute on the button. */
  sortMode: SidebarSortMode
  /** Whether the ordering menu is open; drives the trigger's aria-expanded. */
  sortMenuOpen: boolean
}

export interface SidebarActions {
  renameSession?(sessionId: string, rowEl: HTMLElement): void
  switchSession(id: string): void
  showContextMenu(event: MouseEvent | React.MouseEvent, sessionId: string, rowEl: HTMLElement): void
  toggleProject(workdir: string): void
  projectMenu(key: string, anchor: HTMLElement | null, point: { x: number; y: number } | null): void
  projectNewChat(workdir: string): void
  /** Reveal ten more threads in a group (5 shown first, then +10 per press;
   *  there is no "show less" inside a project group). */
  showMoreThreads(key: string): void
  showMoreProjects?(): void
  showLessProjects?(): void
  loadMoreRecent?(): void
  showLessRecent?(): void
  toggleSection(section: AnySidebarSectionKey): void
  addProjectFromSection(): void
  connectRemoteComputer?(): void
  addRemoteProject?(hostId: string): void
  newRemoteDeviceChat?(hostId: string): void
  reconnectRemoteDevice?(hostId: string): void
  deviceSectionMenu?(hostId: string, anchor: HTMLElement | null, point: { x: number; y: number } | null): void
  projectCloseFinished(key: string): void
  /** Commit a dragged Projects-section order. `keys` is the section's complete
   *  top-to-bottom key list, not an index pair: the host stores that list, and it
   *  stays correct if a row appears or vanishes between the drag and the write. */
  reorderProjects(keys: string[]): void
  reorderConnections?(keys: string[]): void
  reorderSections?(keys: SidebarSectionKey[]): void
  moveSection?(section: SidebarSectionKey, delta: -1 | 1): void
  /** Snooze a Needs-input wait for 60s. */
  snoozeInput(sessionId: string, requestId: string): void
  /** Open the sidebar ordering menu anchored to the section
   *  head action that triggered it. */
  openSortMenu(anchor: HTMLElement): void
  togglePin(sessionId: string): void
  archiveSession(sessionId: string): void
}

export interface SidebarApi {
  render(snapshot: SidebarSnapshot): void
}

// 前导状态槽：working→spinner、failed→红点、
// unread→蓝点、read→灰点，固定 12px 让标题对齐成列。
function leadHtml(state: string): string {
  if (state === 'working') {
    const label = tt('agent_status_running') || 'Running'
    return `<span class="${styles['s-lead']} is-working" role="status" aria-label="${escapeHtml(label)}">${rawIconHtml('s-lead-spinner-track')}</span>`
  }
  if (state === 'failed') {
    const label = tt('cron_status_failed') || 'Failed'
    return `<span class="${styles['s-lead']} is-failed" role="status" aria-label="${escapeHtml(label)}"></span>`
  }
  if (state === 'unread') {
    const label = tt('agent_status_completed') || 'Completed'
    return `<span class="${styles['s-lead']} is-unread" role="status" aria-label="${escapeHtml(label)}"></span>`
  }
  return `<span class="${styles['s-lead']}" aria-hidden="true"></span>`
}

/** Everything before the title in a session row. The title is a real React
 *  element (MarqueeText) so it can own its measurement lifecycle, which means
 *  the row can no longer be one flat HTML string — the parts around it are
 *  rendered through RawHtml with `display: contents` so they stay direct flex
 *  participants of the row, exactly as they were when inlined. */
function sessionRowPrefixHtml(row: SessionRowSpec): string {
  const automationHtml = row.automationLabel
    ? `<span class="${styles['s-automation-source']}" role="img" aria-label="${escapeHtml(row.automationLabel)}">${rawIconHtml('cron-sb-task')}</span>`
    : ''
  const badgeHtml = row.channelLabel ? `<span class="s-channel-badge">${escapeHtml(row.channelLabel)}</span>` : ''
  const worktreeBadgeHtml = row.worktreeTitle !== null
    ? `<span class="s-channel-badge ${styles['s-worktree-badge']}" aria-label="${escapeHtml(row.worktreeTitle)}">${escapeHtml(tt('worktree_badge'))}</span>`
    : ''
  // A waiting row's chip replaces the lead status: the pill IS the state, a dot
  // beside it would double-report.
  const leadState = row.waitingCount > 0 ? 'read' : row.leadState
  return `${leadHtml(leadState)}${automationHtml}${badgeHtml}${worktreeBadgeHtml}`
}

function hostDotClass(status: string | null | undefined): string {
  if (status === 'online') return ' is-online'
  if (status === 'reconnecting') return ' is-reconnecting'
  return ''
}

function sessionRowSuffixHtml(row: SessionRowSpec): string {
  const hostHtml = row.remoteHostName
    ? `<span class="${styles['s-host-badge']}"><span class="${styles['s-host-dot']}${hostDotClass(row.remoteHostStatus)}" aria-hidden="true"></span><span class="${styles['s-host-badge-name']}">${escapeHtml(row.remoteHostName)}</span></span>`
    : ''
  const draftHtml = row.draft ? `<span class="s-draft-badge">${escapeHtml(tt('draft_badge'))}</span>` : ''
  return `${hostHtml}${row.branchIconHtml}${draftHtml}${statusChipHtml(row)}`
}

// ==================== waiting-state chips ====================
//
// Awaiting approval → green chip in the title line (bg green/20).
// Needs input → blue pill at the row's trailing edge (bg blue/15),
// click snoozes the wait for 60s and the pill carries a countdown fill that
// drains toward the deadline and restarts the wait when it empties. Waiting rows
// hide their lead dot: the pill IS the state.

function chipLabel(key: string, fallback: string): string {
  const value = tt(key)
  return value && value !== key ? value : fallback
}

function awaitingApprovalChipHtml(): string {
  const label = chipLabel('session_awaiting_approval', 'Awaiting approval')
  return `<span class="s-status-chip is-approval" role="status">${escapeHtml(label)}</span>`
}

function needsInputPillHtml(row: SessionRowSpec): string {
  const label = chipLabel('session_needs_input', 'Needs input')
  const aria = chipLabel('session_needs_input_aria', 'Needs your input — click to snooze for a minute')
  const snoozeRequestId = row.snoozeRequestId ?? ''
  // Countdown fill: animation-delay holds the bar full until (deadline − 60s),
  // then drains over the remaining window.
  const fill = row.snoozeDeadlineMs != null
    ? `<span class="s-status-pill-fill" aria-hidden="true"></span>`
    : ''
  return `<button class="s-status-pill is-input" type="button" role="status" aria-label="${escapeHtml(aria)}" data-snooze-request="${escapeHtml(snoozeRequestId)}">${fill}<span class="s-status-pill-label">${escapeHtml(label)}</span></button>`
}

/** A friend message awaiting a reply parks a static, non-interactive chip:
 *  unlike the Needs-input pill it carries no snooze affordance. */
function friendAwaitChipHtml(): string {
  const label = chipLabel('friend_await_reply', 'Awaiting reply')
  return `<span class="s-status-chip is-friend" role="status">${escapeHtml(label)}</span>`
}

function statusChipHtml(row: SessionRowSpec): string {
  if (row.waitingCount > 0) {
    if (row.waitingKind === 'input') return needsInputPillHtml(row)
    return awaitingApprovalChipHtml()
  }
  if (row.friendAwaiting) return friendAwaitChipHtml()
  return ''
}

/** The thread-row title renders through MarqueeText with
 *  `animateOnGroupHover`, so the row carries the `kls-marquee-group` hover
 *  marker. Both row kinds use it; keeping it a single global name lets the
 *  marquee stylesheet trigger without knowing about either row class. */
const MARQUEE_GROUP_CLASS = 'kls-marquee-group'

function stopRowActionEvent(e: React.SyntheticEvent) {
  e.stopPropagation()
}

function stopRowActionKeyDown(e: React.KeyboardEvent) {
  if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
}

/** Trailing icon actions revealed on row hover or keyboard focus.
 *  These two icon-only buttons have no visible text labels, so they opt into
 *  localized hover tooltips (`top` placement) alongside `aria-label`. */
function SessionRowActions({ row, actions }: { row: SessionRowSpec; actions: SidebarActions }) {
  const isPending = row.id.startsWith('pending:')
  if (isPending && row.working) return null
  const pinLabel = row.pinned
    ? chipLabel('session_row_unpin', 'Unpin chat')
    : chipLabel('session_row_pin', 'Pin chat')
  const pinIcon = row.pinned ? 'sidebar-row-pinned' : 'sidebar-row-pin'
  const archiveLabel = chipLabel('session_row_archive', 'Archive chat')
  return (
    <span className={styles['session-row-actions']}>
      {!isPending && <button
        type="button"
        className={styles['session-row-action']}
        data-session-action="pin"
        data-pinned={row.pinned ? 'true' : 'false'}
        data-klaus-tooltips="on"
        data-klaus-tip={pinLabel}
        data-klaus-tip-placement="top"
        aria-label={pinLabel}
        onPointerDown={stopRowActionEvent}
        onTouchStart={stopRowActionEvent}
        onKeyDown={stopRowActionKeyDown}
        onClick={(e) => {
          e.stopPropagation()
          actions.togglePin(row.id)
        }}
        dangerouslySetInnerHTML={{ __html: rawIconHtml(pinIcon) }}
      />}
      <button
        type="button"
        className={styles['session-row-action']}
        data-session-action="archive"
        data-klaus-tooltips="on"
        data-klaus-tip={archiveLabel}
        data-klaus-tip-placement="top"
        aria-label={archiveLabel}
        onPointerDown={stopRowActionEvent}
        onTouchStart={stopRowActionEvent}
        onKeyDown={stopRowActionKeyDown}
        onClick={(e) => {
          e.stopPropagation()
          actions.archiveSession(row.id)
        }}
        dangerouslySetInnerHTML={{ __html: rawIconHtml('sidebar-row-archive') }}
      />
    </span>
  )
}

function SessionRow({ row, actions }: { row: SessionRowSpec; actions: SidebarActions }) {
  const rowKey = `session:${row.renderKey ?? row.id}`
  const activeRename = useInlineRenameForRow(row.id, rowKey)
  const isRenaming = Boolean(activeRename)
  return (
    <SessionRowContainer
      className={styles['session-item'] + ' ' + MARQUEE_GROUP_CLASS + (row.active ? ' active' : '') + (row.working ? ' is-working' : '') + (row.completeUnread ? ' is-complete-unread' : '') + (row.waitingCount > 0 ? ' is-waiting' : '') + (isRenaming ? ' is-renaming' : '')}
      row={row}
      rowKey={rowKey}
      isRenaming={isRenaming}
      actions={actions}
      onClick={() => {
        actions.switchSession(row.id)
      }}
    >
      <RawHtml tag="span" className={styles.contents} html={sessionRowPrefixHtml(row)} />
      {activeRename ? (
        <InlineRenameInput key={activeRename.id} rename={activeRename} className={styles['session-rename-input']} />
      ) : (
        <MarqueeText className={styles['s-title']} animateOnGroupHover><span dir="auto">{row.title}</span></MarqueeText>
      )}
      <RawHtml tag="span" className={styles.contents} html={sessionRowSuffixHtml(row)} />
      <SessionRowActions row={row} actions={actions} />
    </SessionRowContainer>
  )
}

/** Collapsed aggregate badge: a spinner while something inside
 *  runs, a dot when something waits or is unread, nothing otherwise. Rendered
 *  only while the owner is folded. */
function collapsedBadgeHtml(badge: CollapsedBadge): string {
  if (badge === 'loading') {
    const label = tt('sidebar_badge_working') || 'Working'
    return `<span class="${styles['s-lead']} is-working" role="status" aria-label="${escapeHtml(label)}">${rawIconHtml('s-lead-spinner-track')}</span>`
  }
  if (badge === 'unread') {
    const label = tt('sidebar_badge_attention') || 'Needs attention'
    return `<span class="${styles['s-lead']} is-unread" role="status" aria-label="${escapeHtml(label)}"></span>`
  }
  return ''
}

/** Section header: a real toggle button with aria-expanded and a disclosure
 *  chevron. The chevron hides until hover/focus but stays visible while the
 *  section is collapsed (rotated -90deg), so a folded section still reads as
 *  expandable.
 *
 *  The chevron sits immediately AFTER the label text. Putting it
 *  before the label (and reserving its width even while hidden) made every
 *  section head read as indented relative to the nav rows above it.
 *
 *  The prop is named `label`, not `title`, because a `title=` attribute on a
 *  sidebar surface would be a tooltip and the tooltip-policy guard is
 *  deliberately strict about that (AGENTS.md). */
function SectionHeader({ label, sectionKey, collapsed, badge, actions, leading, trailing, onSectionPointerDown, suppressToggleRef }: {
  label: string
  sectionKey: AnySidebarSectionKey
  collapsed: boolean
  badge: CollapsedBadge
  actions: SidebarActions
  leading?: React.ReactNode
  trailing?: React.ReactNode
  onSectionPointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void
  suppressToggleRef?: React.MutableRefObject<boolean>
}) {
  const isTopLevelSection = (SIDEBAR_SECTION_KEYS as readonly string[]).includes(sectionKey)
  return (
    <div className={styles['sidebar-section-head']}>
      <button
        type="button"
        className={styles['sidebar-section-toggle'] + (collapsed ? ' is-collapsed' : '')}
        data-section-toggle={sectionKey}
        aria-expanded={collapsed ? 'false' : 'true'}
        onPointerDown={onSectionPointerDown}
        onKeyDown={(e) => {
          if (!isTopLevelSection || !e.altKey) return
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
          e.preventDefault()
          e.stopPropagation()
          actions.moveSection?.(sectionKey as SidebarSectionKey, e.key === 'ArrowUp' ? -1 : 1)
        }}
        onClick={(e) => {
          if (suppressToggleRef?.current) {
            suppressToggleRef.current = false
            e.preventDefault()
            e.stopPropagation()
            return
          }
          actions.toggleSection(sectionKey)
        }}
      >
        {leading}
        <span className={styles['sidebar-section-label']}>{label}</span>
        <span
          aria-hidden="true"
          className={styles['sidebar-section-chevron']}
          dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-sidebar-chevron') }}
        />
      </button>
      {badge ? (
        <span className={styles['sidebar-section-badge']} dangerouslySetInnerHTML={{ __html: collapsedBadgeHtml(badge) }} />
      ) : null}
      {trailing}
    </div>
  )
}

function InfiniteScrollSentinel({ onLoadMore }: { onLoadMore: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const callbackRef = useRef(onLoadMore)
  callbackRef.current = onLoadMore
  useEffect(() => {
    const node = ref.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') return
    const scrollRoot = node.closest('.sidebar-scroll')
    let fired = false
    const observer = new IntersectionObserver((entries) => {
      if (fired) return
      if (entries.some(entry => entry.isIntersecting)) {
        fired = true
        observer.disconnect()
        callbackRef.current()
      }
    }, {
      root: scrollRoot instanceof Element ? scrollRoot : null,
      rootMargin: '160px 0px',
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return <div ref={ref} className={styles['sidebar-infinite-sentinel']} data-sidebar-infinite-sentinel="" />
}

function SessionSection({
  label,
  sectionKey,
  section,
  actions,
  trailing,
  more,
  canShowLess,
  paginationMode,
  keepVisibleWhenEmpty,
  onShowMore,
  onShowLess,
  sectionRef,
  dragging,
  onSectionPointerDown,
  suppressToggleRef,
}: {
  label: string
  sectionKey: AnySidebarSectionKey
  section: SidebarSectionSpec<SessionRowSpec>
  actions: SidebarActions
  trailing?: React.ReactNode
  more?: boolean
  canShowLess?: boolean
  paginationMode?: RecentPaginationMode
  keepVisibleWhenEmpty?: boolean
  onShowMore?: () => void
  onShowLess?: () => void
  sectionRef?: (node: HTMLElement | null) => void
  dragging?: boolean
  onSectionPointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void
  suppressToggleRef?: React.MutableRefObject<boolean>
}) {
  if (section.rows.length === 0 && !keepVisibleWhenEmpty) return null
  return (
    <section
      ref={sectionRef}
      data-sidebar-section={sectionKey}
      className={styles['sidebar-task-section'] + (dragging ? ` ${styles['sidebar-task-section-dragging']}` : '')}
    >
      <SectionHeader
        label={label}
        sectionKey={sectionKey}
        collapsed={section.collapsed}
        badge={section.collapsedBadge}
        actions={actions}
        trailing={trailing}
        onSectionPointerDown={onSectionPointerDown}
        suppressToggleRef={suppressToggleRef}
      />
      {section.collapsed ? null : (
        <div className={styles['sidebar-task-section-body']}>
          {section.rows.map(row => <SessionRow row={row} actions={actions} key={row.renderKey ?? row.id} />)}
          {section.rows.length === 0 && keepVisibleWhenEmpty ? (
            <div className={styles['project-connection-empty']}>{sidebarLabel('sidebar_no_chats', '暂无会话')}</div>
          ) : null}
          {more && paginationMode === 'infiniteScroll' ? (
            <InfiniteScrollSentinel key={section.rows.length} onLoadMore={() => onShowMore?.()} />
          ) : null}
          {more && paginationMode !== 'infiniteScroll' ? (
            <button
              type="button"
              className={styles['sidebar-section-more']}
              data-section-show-more={sectionKey}
              onClick={(e) => { e.stopPropagation(); onShowMore?.() }}
            >
              {sidebarLabel('project_threads_show_more', '展开显示')}
            </button>
          ) : null}
          {!more && canShowLess && paginationMode === 'button' ? (
            <button
              type="button"
              className={styles['sidebar-section-more']}
              data-section-show-less={sectionKey}
              onClick={(e) => { e.stopPropagation(); onShowLess?.() }}
            >
              {sidebarLabel('sidebar_show_less', '收起')}
            </button>
          ) : null}
        </div>
      )}
    </section>
  )
}

// ==================== projects 组（含开合动画） ====================
// 动画机制对齐旧 animateProjectThreadListOpen/collapse…WithAnimation：高度/
// 内边距/透明度/位移四通道过渡，transitionend(height) 或 300ms 兜底收尾。
// React 姿势：入场在 mount 后播（justOpened）；退场保留节点播完再回调
// closeFinished 让数据面真正移除（closing 标记驱动）。

function reduceSidebarMotion(): boolean {
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
}

function threadListPadding(list: HTMLElement) {
  const style = getComputedStyle(list)
  return { top: style.paddingTop, bottom: style.paddingBottom }
}

function clearThreadListMotionStyles(list: HTMLElement) {
  list.style.height = ''
  list.style.opacity = ''
  list.style.transform = ''
  list.style.paddingTop = ''
  list.style.paddingBottom = ''
}

function animateThreadListOpen(list: HTMLElement) {
  if (!list || reduceSidebarMotion()) return
  const targetHeight = list.scrollHeight
  const padding = threadListPadding(list)
  list.classList.add('is-animating')
  list.style.height = '0px'
  list.style.paddingTop = '0px'
  list.style.paddingBottom = '0px'
  list.style.opacity = '0'
  list.style.transform = 'translateY(-2px)'
  list.getBoundingClientRect()
  requestAnimationFrame(() => {
    list.style.height = `${targetHeight}px`
    list.style.paddingTop = padding.top
    list.style.paddingBottom = padding.bottom
    list.style.opacity = '1'
    list.style.transform = 'translateY(0)'
  })
  const cleanup = (event?: TransitionEvent) => {
    if (event && event.propertyName !== 'height') return
    list.classList.remove('is-animating')
    clearThreadListMotionStyles(list)
    list.removeEventListener('transitionend', cleanup as any)
  }
  list.addEventListener('transitionend', cleanup as any)
  setTimeout(() => cleanup(), 300)
}

function projectThreadPrefixHtml(row: ProjectThreadRowSpec): string {
  const automationHtml = row.automationLabel
    ? `<span class="${styles['s-automation-source']}" role="img" aria-label="${escapeHtml(row.automationLabel)}">${rawIconHtml('cron-sb-task')}</span>`
    : ''
  const leadState = row.waitingCount > 0 ? 'read' : row.leadState
  return `${leadHtml(leadState)}${automationHtml}`
}

function projectThreadSuffixHtml(row: ProjectThreadRowSpec): string {
  return `${row.branchIconHtml}${statusChipHtml(row)}`
}

function ProjectThreadRow({ row, actions }: { row: ProjectThreadRowSpec; actions: SidebarActions }) {
  const rowKey = `project-thread:${row.renderKey ?? row.id}`
  const activeRename = useInlineRenameForRow(row.id, rowKey)
  const isRenaming = Boolean(activeRename)
  return (
    <SessionRowContainer
      className={styles['project-thread-item'] + ' ' + MARQUEE_GROUP_CLASS + (row.active ? ' active' : '') + (row.working ? ' is-working' : '') + (row.completeUnread ? ' is-complete-unread' : '') + (row.waitingCount > 0 ? ' is-waiting' : '') + (isRenaming ? ' is-renaming' : '')}
      row={row}
      rowKey={rowKey}
      isRenaming={isRenaming}
      actions={actions}
      onClick={() => {
        actions.switchSession(row.id)
      }}
    >
      <RawHtml tag="span" className={styles.contents} html={projectThreadPrefixHtml(row)} />
      {activeRename ? (
        <InlineRenameInput key={activeRename.id} rename={activeRename} className={styles['session-rename-input']} />
      ) : (
        <MarqueeText className={styles['project-thread-title']} animateOnGroupHover><span dir="auto">{row.title}</span></MarqueeText>
      )}
      <RawHtml tag="span" className={styles.contents} html={projectThreadSuffixHtml(row)} />
      <SessionRowActions row={row} actions={actions} />
    </SessionRowContainer>
  )
}

/** Shared row shell for both row kinds: keyboard activation, the context menu,
 *  and the Needs-input pill's snooze click. A snooze click must not also switch
 *  sessions, so the pill button stops propagation. */
function SessionRowContainer({ className, row, rowKey, isRenaming, actions, onClick, children }: {
  className: string
  row: SessionRowSpec
  rowKey: string
  isRenaming?: boolean
  actions: SidebarActions
  onClick: (e: React.MouseEvent) => void
  children: React.ReactNode
}) {
  return (
    <div
      className={className}
      data-session-id={row.id}
      data-rename-row-key={rowKey}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={row.active ? 'page' : undefined}
      data-waiting={row.waitingCount > 0 ? row.waitingKind : undefined}
      onClick={(e) => {
        if (isRenaming || (e.target as HTMLElement).closest('input')) return
        if ((e.target as HTMLElement).closest('[data-session-action]')) return
        const snoozeBtn = (e.target as HTMLElement).closest('.s-status-pill') as HTMLElement | null
        if (snoozeBtn) {
          e.stopPropagation()
          const requestId = snoozeBtn.dataset.snoozeRequest || ''
          if (requestId) actions.snoozeInput(row.id, requestId)
          return
        }
        onClick(e)
      }}
      onKeyDown={(e) => {
        if (isRenaming || (e.target as HTMLElement).closest('button, input')) return
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        onClick(e as unknown as React.MouseEvent)
      }}
      onDoubleClick={(e) => {
        if (isRenaming || (e.target as Element).closest('input, [data-session-action], .s-status-pill')) return
        e.preventDefault()
        e.stopPropagation()
        actions.renameSession?.(row.id, e.currentTarget)
      }}
      onContextMenu={(e) => {
        if (isRenaming || (e.target as HTMLElement).closest('input')) return
        actions.showContextMenu(e, row.id, e.currentTarget as HTMLElement)
      }}
    >
      {children}
    </div>
  )
}

function ProjectThreadList({ project, actions }: { project: ProjectRowSpec; actions: SidebarActions }) {
  const ref = useRef<HTMLDivElement>(null)
  const closingStarted = useRef(false)

  // 入场动画：本次快照刚打开时在 mount 帧播。
  useLayoutEffect(() => {
    if (project.justOpened && ref.current) animateThreadListOpen(ref.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 退场动画：closing 置位后播一次，完成（transitionend height 或 300ms）
  // 回调 closeFinished 让数据面移除本节点。
  useLayoutEffect(() => {
    if (!project.closing || closingStarted.current) return
    const list = ref.current
    if (!list) return
    closingStarted.current = true
    if (reduceSidebarMotion()) {
      actions.projectCloseFinished(project.key)
      return
    }
    const startHeight = list.getBoundingClientRect().height
    const padding = threadListPadding(list)
    list.classList.add('is-animating', 'is-closing')
    list.style.height = `${startHeight}px`
    list.style.paddingTop = padding.top
    list.style.paddingBottom = padding.bottom
    list.style.opacity = '1'
    list.style.transform = 'translateY(0)'
    list.getBoundingClientRect()
    requestAnimationFrame(() => {
      list.style.height = '0px'
      list.style.paddingTop = '0px'
      list.style.paddingBottom = '0px'
      list.style.opacity = '0'
      list.style.transform = 'translateY(-2px)'
    })
    let finished = false
    const finish = (event?: TransitionEvent) => {
      if (finished || (event && event.propertyName !== 'height')) return
      finished = true
      list.removeEventListener('transitionend', finish as any)
      actions.projectCloseFinished(project.key)
    }
    list.addEventListener('transitionend', finish as any)
    setTimeout(() => finish(), 300)
  }, [project.closing])

  // 退场动画未播完就重新展开：节点不卸载（key 稳定），于是残留的内联
  // height/opacity 0 与 is-closing 类会留在 DOM 上——数据面已经展开、行也在，
  // 视觉上却塌成零高并停在那里。只在确实带着 is-closing（退场被打断）时清理，
  // 避免误伤正在播放的入场动画。挂载帧不走这条（无 is-closing）。
  useLayoutEffect(() => {
    if (project.closing) return
    closingStarted.current = false
    const list = ref.current
    if (!list || !list.classList.contains('is-closing')) return
    list.classList.remove('is-animating', 'is-closing')
    clearThreadListMotionStyles(list)
    if (project.justOpened) animateThreadListOpen(list)
  }, [project.closing, project.justOpened])

  const threads = project.threads
  const isRemoteConnection = project.connectionKind === 'remote'
  const isConnectionOffline = isRemoteConnection && project.remoteHostStatus !== 'online'
  const isReconnecting = project.remoteHostStatus === 'reconnecting'
  if (!threads && !project.connectionKind) return null
  const rows = threads?.rows ?? []
  return (
    <div className={styles['project-thread-list']} data-project-key={project.key} ref={ref}>
      {isConnectionOffline && project.remoteHostId ? (
        <div className={styles['sidebar-device-offline-bar']}>
          <span className={styles['sidebar-device-offline-text']}>
            {isReconnecting
              ? sidebarLabel('device_reconnecting', '正在重连…')
              : sidebarLabel('device_section_offline_hint', '设备离线 · 可浏览已缓存会话')}
          </span>
          <button
            type="button"
            className={styles['sidebar-device-reconnect-btn']}
            disabled={isReconnecting}
            onClick={(e) => { e.stopPropagation(); actions.reconnectRemoteDevice?.(project.remoteHostId!) }}
          >
            {isReconnecting
              ? sidebarLabel('device_reconnecting_short', '重连中')
              : sidebarLabel('device_reconnect_action', '重新连接')}
          </button>
        </div>
      ) : null}
      {rows.map(row => <ProjectThreadRow row={row} actions={actions} key={row.renderKey ?? row.id} />)}
      {project.connectionKind && rows.length === 0 ? (
        <div className={styles['project-connection-empty']}>{sidebarLabel('sidebar_no_chats', '暂无会话')}</div>
      ) : null}
      {threads?.more ? (
        <button
          type="button" className={styles['project-thread-more']}
          onClick={(e) => { e.stopPropagation(); actions.showMoreThreads(project.key) }}
        >{tt('project_threads_show_more')}</button>
      ) : null}
    </div>
  )
}

/** A project row has no chevron — group expansion is signalled by swapping the
 *  folder glyph. Identity wins over state: a remote host
 *  keeps its own icon and never swaps, so an SSH project (the remote analogue)
 *  and a multi-folder workspace (the stacked-folder identity) keep theirs too.
 *  Only an ordinary folder flips open/closed. */
function projectFolderIconName(project: ProjectRowSpec, open: boolean): string {
  if (project.connectionKind) return 'run-mode-local'
  if (project.ssh) return 'project-sb-3'
  if (project.isWorkspace) return 'project-sb-workspace'
  if (project.isFriend) return 'sb-nav-friends'
  return open ? 'project-sb-open' : 'project-sb'
}

function projectLeadIconHtml(project: ProjectRowSpec, open: boolean): string {
  if (project.connectionKind === 'remote') {
    return `<span class="${styles['project-connection-lead']}">${rawIconHtml('run-mode-local')}<span class="${styles['project-connection-dot']}${hostDotClass(project.remoteHostStatus)}" aria-hidden="true"></span></span>`
  }
  return rawIconHtml(projectFolderIconName(project, open))
}

function projectActionControlsHtml(project: ProjectRowSpec): string {
  if (project.isFriend) return ''
  if (project.connectionKind === 'local') {
    const newLabel = sidebarLabel('new_chat', '新建对话')
    return `
    <button class="${styles['project-sb-new']}" type="button" aria-label="${escapeHtml(newLabel)}">
      ${rawIconHtml('chat-project-new-chat')}
    </button>`
  }
  if (project.connectionKind === 'remote') {
    const moreLabel = sidebarLabel('device_section_more', '{device} 设备菜单').replace('{device}', project.name)
    const newLabel = sidebarLabel('device_section_new_chat', '在 {device} 上新建会话').replace('{device}', project.name)
    return `
    <button class="${styles['project-sb-more']}" type="button" aria-label="${escapeHtml(moreLabel)}">
      ${rawIconHtml('chat-project-more')}
    </button>
    <button class="${styles['project-sb-new']}" type="button" aria-label="${escapeHtml(newLabel)}">
      ${rawIconHtml('chat-project-new-chat')}
    </button>`
  }
  return `
    <button class="${styles['project-sb-more']}" type="button" aria-label="${escapeHtml(tt('project_menu'))}">
      ${rawIconHtml('chat-project-more')}
    </button>
    <button class="${styles['project-sb-new']}" type="button" aria-label="${escapeHtml(tt('project_new_chat'))}">
      ${rawIconHtml('chat-project-new-chat')}
    </button>`
}

function ProjectRow({ project, actions }: { project: ProjectRowSpec; actions: SidebarActions }) {
  const open = project.expanded && !project.closing
  const drag = useProjectGroupDrag(project.key)
  const reorder = useProjectReorder()
  // The line is a SIBLING above the group, not a child of it: it marks the
  // boundary the group will be inserted at, and a boundary belongs to no group.
  const showsIndicator = reorder?.dropIndicator?.beforeKey === project.key
  const hostTagHtml = !project.connectionKind && project.remoteHostName
    ? `<span class="${styles['project-sb-host']}"><span class="${styles['s-host-dot']}${hostDotClass(project.remoteHostStatus)}" aria-hidden="true"></span><span class="${styles['project-sb-host-name']}">${escapeHtml(project.remoteHostName)}</span></span>`
    : ''
  return (
    <>
      {showsIndicator ? <ProjectDropIndicator /> : null}
      <div ref={drag.group.ref} style={drag.group.style} className={drag.group.className} {...(drag.group.inert ? { inert: true } : {})}>
      <div
        ref={drag.row.ref}
        aria-roledescription={drag.row['aria-roledescription']}
        aria-describedby={drag.row['aria-describedby']}
        onPointerDown={drag.row.onPointerDown}
        className={styles['project-sb-item'] + (project.active ? ' active' : '')}
        data-project-key={project.key}
        data-connection-kind={project.connectionKind}
        tabIndex={0}
        aria-expanded={open ? 'true' : 'false'}
        onClick={(e) => {
          const target = e.target as HTMLElement
          if (target.closest(`.${styles['project-sb-more']}`)) {
            e.stopPropagation()
            actions.projectMenu(project.key, target.closest(`.${styles['project-sb-more']}`) as HTMLElement, null)
            return
          }
          if (target.closest(`.${styles['project-sb-new']}`)) {
            e.stopPropagation()
            actions.projectNewChat(project.key)
            return
          }
          actions.toggleProject(project.key)
        }}
        onKeyDown={(e) => {
          // The reorder path gets the arrow keys first: it stops propagation on a
          // handled press, so the activate gesture below never sees it.
          drag.onReorderKeyDown(e)
          if (e.defaultPrevented) return
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          actions.toggleProject(project.key)
        }}
        onContextMenu={(e) => {
          if (project.connectionKind === 'local') return
          e.preventDefault()
          e.stopPropagation()
          actions.projectMenu(project.key, null, { x: e.clientX, y: e.clientY })
        }}
        dangerouslySetInnerHTML={{
          __html: `
    ${projectLeadIconHtml(project, open)}
    <span class="${styles['project-sb-title']}">${escapeHtml(project.name)}</span>
    ${hostTagHtml}
    ${open ? '' : `<span class="${styles['project-sb-badge']}">${collapsedBadgeHtml(project.collapsedBadge)}</span>`}
    ${project.isFriend && project.pendingCount ? `<span class="${styles['s-group-count']}" role="status" aria-label="${escapeHtml(sidebarLabel('sidebar_badge_attention', 'Needs attention'))}: ${project.pendingCount}">${project.pendingCount > 99 ? '99+' : project.pendingCount}</span>` : ''}
    ${projectActionControlsHtml(project)}`,
        }}
      />
      {(project.expanded || project.closing) && (project.threads || project.connectionKind) ? (
        <ProjectThreadList project={project} actions={actions} key={`list-${project.key}`} />
      ) : null}
      </div>
    </>
  )
}

/** The end-of-list insertion slot. A drop below the last group has no group of
 *  its own to hang the line on, so it gets one of its own at the list's tail. */
function ProjectListEndIndicator() {
  const reorder = useProjectReorder()
  const target = reorder?.dropIndicator
  if (target == null || target.beforeKey !== null) return null
  return <ProjectDropIndicator />
}

export type Store = StoreApi<{ snapshot: SidebarSnapshot | null }>

function sidebarLabel(key: string, fallback: string) {
  const value = tt(key)
  return value && value !== key ? value : fallback
}

function RemoteDeviceSection({ device, actions }: { device: RemoteDeviceSectionSpec; actions: SidebarActions }) {
  const isOnline = device.status === 'online'
  const isReconnecting = device.status === 'reconnecting'
  const dotCls = isOnline ? ' is-online' : isReconnecting ? ' is-reconnecting' : ''
  const hasAnyItems = device.pinnedRows.length > 0 || device.projectRows.length > 0 || device.recentRows.length > 0
  return (
    <section
      className={`${styles['sidebar-task-section']} ${styles['sidebar-device-section']}`}
      data-remote-device-section={device.hostId}
      data-remote-device-status={device.status}
    >
      <SectionHeader
        label={device.name}
        sectionKey={device.sectionKey}
        collapsed={device.collapsed}
        badge={device.collapsed ? device.collapsedBadge : null}
        actions={actions}
        leading={(
          <>
            <span
              aria-hidden="true"
              className={styles['sidebar-device-lead-icon']}
              dangerouslySetInnerHTML={{ __html: rawIconHtml('run-mode-local') }}
            />
            <span aria-hidden="true" className={styles['sidebar-device-dot'] + dotCls} />
          </>
        )}
        trailing={(
          <>
            <button
              type="button"
              className={styles['sidebar-section-action'] + (!hasAnyItems ? ` ${styles['sidebar-section-action-visible']}` : '')}
              aria-label={sidebarLabel('device_section_add_project', '在 {device} 上添加项目').replace('{device}', device.name)}
              onClick={(e) => { e.stopPropagation(); actions.addRemoteProject?.(device.hostId) }}
              dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-add') }}
            />
            <button
              type="button"
              className={styles['sidebar-section-action']}
              aria-haspopup="menu"
              aria-label={sidebarLabel('device_section_more', '{device} 设备菜单').replace('{device}', device.name)}
              onClick={(e) => { e.stopPropagation(); actions.deviceSectionMenu?.(device.hostId, e.currentTarget, null) }}
              dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-more') }}
            />
          </>
        )}
      />
      {device.collapsed ? null : (
        <div className={styles['sidebar-task-section-body']}>
          {!isOnline ? (
            <div className={styles['sidebar-device-offline-bar']}>
              <span className={styles['sidebar-device-offline-text']}>
                {isReconnecting
                  ? sidebarLabel('device_reconnecting', '正在重连…')
                  : sidebarLabel('device_section_offline_hint', '设备离线 · 可浏览已缓存会话')}
              </span>
              <button
                type="button"
                className={styles['sidebar-device-reconnect-btn']}
                disabled={isReconnecting}
                onClick={() => actions.reconnectRemoteDevice?.(device.hostId)}
              >
                {isReconnecting
                  ? sidebarLabel('device_reconnecting_short', '重连中')
                  : sidebarLabel('device_reconnect_action', '重新连接')}
              </button>
            </div>
          ) : null}
          {device.pinnedRows.length > 0 ? (
            <div className={styles['sidebar-device-sublist']}>
              {device.pinnedRows.map(row => <SessionRow row={row} actions={actions} key={row.renderKey ?? row.id} />)}
            </div>
          ) : null}
          {device.projectRows.length > 0 ? (
            <div className={styles['project-sb-body']} role="list" data-project-reorder="off">
              {device.projectRows.map(project => <ProjectRow project={project} actions={actions} key={project.key} />)}
            </div>
          ) : null}
          {device.recentRows.length > 0 ? (
            <div className={styles['sidebar-device-sublist']}>
              {device.recentRows.map(row => <SessionRow row={row} actions={actions} key={row.renderKey ?? row.id} />)}
            </div>
          ) : null}
          {!hasAnyItems ? (
            <button
              type="button"
              className={styles['project-empty-add']}
              onClick={() => actions.addRemoteProject?.(device.hostId)}
            >
              <span
                className={styles['project-empty-add-icon']}
                aria-hidden="true"
                dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-add') }}
              />
              <span>{sidebarLabel('device_section_empty_add', '添加远程项目文件夹')}</span>
            </button>
          ) : null}
        </div>
      )}
    </section>
  )
}

function SortMenuButton({ snapshot, actions }: { snapshot: SidebarSnapshot; actions: SidebarActions }) {
  return (
    <button
      type="button"
      className={styles['sidebar-section-action']}
      aria-haspopup="menu"
      aria-expanded={snapshot.sortMenuOpen ? 'true' : 'false'}
      aria-label={snapshot.sortMode === 'priority'
        ? sidebarLabel('sidebar_sort_priority_desc', 'Needs input and unread chats first')
        : sidebarLabel('sidebar_sort_updated_desc', 'Sort chats by last updated time')}
      onClick={(e) => { e.stopPropagation(); actions.openSortMenu(e.currentTarget) }}
      dangerouslySetInnerHTML={{ __html: rawIconHtml('sidebar-sort') }}
    />
  )
}

interface SectionDragState {
  activeKey: SidebarSectionKey
  beforeKey: SidebarSectionKey | null | undefined
  pointerX: number
  pointerY: number
  label: string
}

export function SidebarRoot({ store, actions }: { store: Store; actions: SidebarActions }) {
  const snapshot = useStore(store, state => state.snapshot)
  const sectionNodesRef = useRef<Partial<Record<SidebarSectionKey, HTMLElement | null>>>({})
  const suppressToggleRef = useRef(false)
  const [sectionDrag, setSectionDrag] = useState<SectionDragState | null>(null)

  if (!snapshot) return null
  const organizeMode: SidebarOrganizeMode = snapshot.organizeMode ?? 'project'
  const isConnectionMode = organizeMode === 'connection'
  const isListMode = organizeMode === 'list'
  const remoteDevices = snapshot.remoteDevices ?? []
  const projectsHeading = isConnectionMode
    ? sidebarLabel('sidebar_connections', '设备')
    : remoteDevices.length > 0
      ? sidebarLabel('local_projects', '本机项目')
      : sidebarLabel('projects', '项目')

  const rawOrder = snapshot.sectionOrder ?? [...SIDEBAR_SECTION_KEYS]
  const orderedKeys: SidebarSectionKey[] = [
    ...rawOrder.filter((key): key is SidebarSectionKey => (SIDEBAR_SECTION_KEYS as readonly string[]).includes(key)),
    ...SIDEBAR_SECTION_KEYS.filter(key => !rawOrder.includes(key)),
  ]
  const isSectionVisible = (key: SidebarSectionKey): boolean => {
    if (key === 'pinned') return snapshot.pinned.rows.length > 0
    if (key === 'channels') return snapshot.channels.rows.length > 0
    if (key === 'projects') return !isListMode && !snapshot.projects.hidden
    return snapshot.recent.rows.length > 0 || snapshot.recent.keepVisibleWhenEmpty === true
  }
  const visibleSectionKeys = orderedKeys.filter(isSectionVisible)
  const canReorderSections = visibleSectionKeys.length > 1 && typeof actions.reorderSections === 'function'

  const sectionLabelOf = (key: SidebarSectionKey): string => {
    if (key === 'pinned') return sidebarLabel('pinned_chats', '置顶任务')
    if (key === 'channels') return sidebarLabel('im_sessions', '渠道会话')
    if (key === 'projects') return projectsHeading
    return sidebarLabel('recent_chats', '最近任务')
  }

  const startSectionPointerDrag = (sectionKey: SidebarSectionKey) => (event: React.PointerEvent<HTMLButtonElement>) => {
    if (!canReorderSections || event.button !== 0) return
    const startX = event.clientX
    const startY = event.clientY
    const label = sectionLabelOf(sectionKey)
    let dragging = false
    let latestTarget: { beforeKey: string | null } | null = null

    const computeTarget = (clientY: number): { beforeKey: string | null } | null => {
      const activeNode = sectionNodesRef.current[sectionKey]
      const activeBox = activeNode?.getBoundingClientRect()
      const activeRect = activeBox ? { top: activeBox.top, bottom: activeBox.bottom } : { top: clientY - 12, bottom: clientY + 12 }
      let overKey: SidebarSectionKey | null = null
      let bestDist = Number.POSITIVE_INFINITY
      for (const candidate of visibleSectionKeys) {
        const node = sectionNodesRef.current[candidate]
        if (!node) continue
        const box = node.getBoundingClientRect()
        if (clientY >= box.top && clientY <= box.bottom) {
          overKey = candidate
          break
        }
        const mid = (box.top + box.bottom) / 2
        const dist = Math.abs(clientY - mid)
        if (dist < bestDist) {
          bestDist = dist
          overKey = candidate
        }
      }
      if (!overKey) return null
      const overBox = sectionNodesRef.current[overKey]!.getBoundingClientRect()
      const placement = dropPlacement(activeRect, clientY, { top: overBox.top, bottom: overBox.bottom })
      return dropTargetFrom(visibleSectionKeys, sectionKey, overKey, placement)
    }

    const onMove = (moveEv: PointerEvent) => {
      const dx = moveEv.clientX - startX
      const dy = moveEv.clientY - startY
      if (!dragging && Math.hypot(dx, dy) < 6) return
      dragging = true
      suppressToggleRef.current = true
      latestTarget = computeTarget(moveEv.clientY)
      setSectionDrag({
        activeKey: sectionKey,
        beforeKey: latestTarget ? (latestTarget.beforeKey as SidebarSectionKey | null) : undefined,
        pointerX: moveEv.clientX,
        pointerY: moveEv.clientY,
        label,
      })
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
    }

    const onUp = () => {
      cleanup()
      if (dragging) {
        setSectionDrag(null)
        if (latestTarget) {
          const nextVisible = moveBefore(visibleSectionKeys, sectionKey, latestTarget.beforeKey) as SidebarSectionKey[]
          actions.reorderSections?.(nextVisible)
        }
        setTimeout(() => { suppressToggleRef.current = false }, 0)
      }
    }

    const onCancel = () => {
      cleanup()
      if (dragging) {
        setSectionDrag(null)
        setTimeout(() => { suppressToggleRef.current = false }, 0)
      }
    }

    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
  }

  const renderSection = (key: SidebarSectionKey) => {
    if (!isSectionVisible(key)) return null
    const showBeforeIndicator = sectionDrag?.beforeKey === key
    const isDraggingThis = sectionDrag?.activeKey === key

    if (key === 'pinned') {
      return (
        <div key="pinned" className={styles.contents}>
          {showBeforeIndicator ? <ProjectDropIndicator /> : null}
          <SessionSection
            label={sectionLabelOf('pinned')}
            sectionKey="pinned"
            section={snapshot.pinned}
            actions={actions}
            sectionRef={(node) => { sectionNodesRef.current.pinned = node }}
            dragging={isDraggingThis}
            onSectionPointerDown={canReorderSections ? startSectionPointerDrag('pinned') : undefined}
            suppressToggleRef={suppressToggleRef}
          />
        </div>
      )
    }

    if (key === 'channels') {
      return (
        <div key="channels" className={styles.contents}>
          {showBeforeIndicator ? <ProjectDropIndicator /> : null}
          <SessionSection
            label={sectionLabelOf('channels')}
            sectionKey="channels"
            section={snapshot.channels}
            actions={actions}
            sectionRef={(node) => { sectionNodesRef.current.channels = node }}
            dragging={isDraggingThis}
            onSectionPointerDown={canReorderSections ? startSectionPointerDrag('channels') : undefined}
            suppressToggleRef={suppressToggleRef}
          />
        </div>
      )
    }

    if (key === 'projects') {
      const reorderHandler = isConnectionMode
        ? (actions.reorderConnections ?? actions.reorderProjects)
        : actions.reorderProjects
      return (
        <div key="projects" className={styles.contents}>
          {showBeforeIndicator ? <ProjectDropIndicator /> : null}
          <section
            ref={(node) => { sectionNodesRef.current.projects = node }}
            data-sidebar-section="projects"
            className={styles['sidebar-task-section'] + (isDraggingThis ? ` ${styles['sidebar-task-section-dragging']}` : '')}
          >
            <SectionHeader
              label={projectsHeading}
              sectionKey="projects"
              collapsed={snapshot.projects.collapsed}
              badge={snapshot.projects.rows.length > 0 ? snapshot.projects.collapsedBadge : null}
              actions={actions}
              onSectionPointerDown={canReorderSections ? startSectionPointerDrag('projects') : undefined}
              suppressToggleRef={suppressToggleRef}
              trailing={(
                <>
                  <SortMenuButton snapshot={snapshot} actions={actions} />
                  {isConnectionMode ? (
                    actions.connectRemoteComputer ? (
                      <button
                        type="button"
                        className={styles['sidebar-section-action']}
                        aria-label={sidebarLabel('remote_device_modal_title', '连接远程设备')}
                        onClick={(e) => { e.stopPropagation(); actions.connectRemoteComputer?.() }}
                        dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-add') }}
                      />
                    ) : null
                  ) : (
                    <button
                      type="button"
                      className={styles['sidebar-section-action'] + (snapshot.projects.rows.length === 0 ? ` ${styles['sidebar-section-action-visible']}` : '')}
                      aria-label={sidebarLabel('project_add', '添加项目')}
                      onClick={(e) => { e.stopPropagation(); actions.addProjectFromSection() }}
                      dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-add') }}
                    />
                  )}
                </>
              )}
            />
            {snapshot.projects.collapsed ? null : snapshot.projects.rows.length > 0 ? (
              <>
                <ProjectReorderList
                  keys={snapshot.projects.rows.map(project => project.key)}
                  reorderable={snapshot.projects.rows.length > 1}
                  pending={snapshot.projects.reorderPending === true}
                  onCommit={reorderHandler}
                  overlayFor={rowKey => {
                    const project = snapshot.projects.rows.find(row => row.key === rowKey)
                    if (!project) return null
                    return {
                      iconHtml: projectLeadIconHtml(project, project.expanded && !project.closing),
                      label: project.name,
                    }
                  }}
                >
                  {snapshot.projects.rows.map(project => <ProjectRow project={project} actions={actions} key={project.key} />)}
                  <ProjectListEndIndicator />
                </ProjectReorderList>
                {!isConnectionMode && snapshot.projects.more ? (
                  <button
                    type="button"
                    className={styles['sidebar-section-more']}
                    data-projects-show-more=""
                    onClick={(e) => { e.stopPropagation(); actions.showMoreProjects?.() }}
                  >
                    {sidebarLabel('project_threads_show_more', '展开显示')}
                  </button>
                ) : null}
                {!isConnectionMode && !snapshot.projects.more && snapshot.projects.canShowLess ? (
                  <button
                    type="button"
                    className={styles['sidebar-section-more']}
                    data-projects-show-less=""
                    onClick={(e) => { e.stopPropagation(); actions.showLessProjects?.() }}
                  >
                    {sidebarLabel('sidebar_show_less', '收起')}
                  </button>
                ) : null}
              </>
            ) : (
              <button
                type="button"
                className={styles['project-empty-add']}
                onClick={() => actions.addProjectFromSection()}
              >
                <span
                  className={styles['project-empty-add-icon']}
                  aria-hidden="true"
                  dangerouslySetInnerHTML={{ __html: rawIconHtml('chat-project-add') }}
                />
                <span>{sidebarLabel('projects_empty_add', '添加项目文件夹')}</span>
              </button>
            )}
          </section>
        </div>
      )
    }

    return (
      <div key="recent" className={styles.contents}>
        {showBeforeIndicator ? <ProjectDropIndicator /> : null}
        <SessionSection
          label={sectionLabelOf('recent')}
          sectionKey="recent"
          section={snapshot.recent}
          actions={actions}
          more={snapshot.recent.more}
          canShowLess={snapshot.recent.canShowLess}
          paginationMode={snapshot.recent.paginationMode}
          keepVisibleWhenEmpty={snapshot.recent.keepVisibleWhenEmpty}
          onShowMore={actions.loadMoreRecent}
          onShowLess={actions.showLessRecent}
          sectionRef={(node) => { sectionNodesRef.current.recent = node }}
          dragging={isDraggingThis}
          onSectionPointerDown={canReorderSections ? startSectionPointerDrag('recent') : undefined}
          suppressToggleRef={suppressToggleRef}
          trailing={<SortMenuButton snapshot={snapshot} actions={actions} />}
        />
      </div>
    )
  }

  return (
    <div className={styles['unified-sidebar']}>
      {orderedKeys.map(renderSection)}
      {sectionDrag?.beforeKey === null ? <ProjectDropIndicator /> : null}
      {remoteDevices.map(device => (
        <RemoteDeviceSection device={device} actions={actions} key={device.sectionKey} />
      ))}
      {sectionDrag && typeof document !== 'undefined' && document.body ? createPortal(
        <div
          className={styles['project-reorder-overlay']}
          style={{
            position: 'fixed',
            left: `${Math.max(8, sectionDrag.pointerX - 24)}px`,
            top: `${Math.max(8, sectionDrag.pointerY - 14)}px`,
            pointerEvents: 'none',
            zIndex: 1005,
          }}
        >
          <span className={styles['project-reorder-overlay-label']}>{sectionDrag.label}</span>
        </div>,
        document.body,
      ) : null}
    </div>
  )
}

export function mountSidebar({ rootEl, actions }: {
  rootEl: HTMLElement | null
  actions: SidebarActions
}): SidebarApi | null {
  if (!rootEl) return null
  const store = createStore<{ snapshot: SidebarSnapshot | null }>(() => ({ snapshot: null })) as Store
  createRoot(rootEl).render(<SidebarRoot store={store} actions={actions} />)
  return {
    render(snapshot) {
      store.setState({ snapshot })
    },
  }
}
