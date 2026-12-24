// Live data and action providers for the global command menu.
// Lives in the `composer-modules` chunk so desktop main bundle stays untouched.
import { getMainModelPaletteBridge, type MainModelPaletteSnapshot } from '../composer/model-select'
import { commandMenuExtText } from '../../i18n/command-menu-ext-messages'
import { windowRestoreText } from '../../i18n/window-restore-messages'
import { t } from '../../i18n'
import {
  buildCommandMenuLocations,
  type CommandMenuCommand,
  type CommandMenuLocation,
  type CommandMenuMode,
  type CommandMenuOption,
  type RawProjectRecord,
  type RawWorkspaceRecord,
} from './model'

const w = () => window as any

export type ThemeChoice = 'system' | 'light' | 'dark'

export function currentThemeChoice(): ThemeChoice {
  if (typeof document === 'undefined') return 'system'
  const raw = document.documentElement.dataset.themeChoice
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

export function themeChoiceLabel(choice: ThemeChoice): string {
  if (choice === 'light') return commandMenuExtText('cm_theme_light')
  if (choice === 'dark') return commandMenuExtText('cm_theme_dark')
  return commandMenuExtText('cm_theme_system')
}

export async function loadSavedCommandMenuLocations(): Promise<CommandMenuLocation[]> {
  const klaus = w().klaus
  if (!klaus) return []
  const [workspacesResult, projectsResult] = await Promise.allSettled([
    typeof klaus.workspaces?.list === 'function' ? klaus.workspaces.list() : Promise.resolve([]),
    typeof klaus.projects?.list === 'function' ? klaus.projects.list() : Promise.resolve({ roots: [], labels: {} }),
  ])
  const workspaces: RawWorkspaceRecord[] = workspacesResult.status === 'fulfilled' && Array.isArray(workspacesResult.value)
    ? workspacesResult.value
    : []
  const projectsPayload = projectsResult.status === 'fulfilled' && projectsResult.value && typeof projectsResult.value === 'object'
    ? (projectsResult.value as { roots?: unknown; labels?: Record<string, string> })
    : null
  const projects: RawProjectRecord[] = Array.isArray(projectsPayload?.roots)
    ? (projectsPayload.roots as RawProjectRecord[])
    : []
  const labels = projectsPayload?.labels && typeof projectsPayload.labels === 'object'
    ? projectsPayload.labels
    : undefined
  return buildCommandMenuLocations(workspaces, projects, labels)
}

export function openCommandMenuLocation(location: CommandMenuLocation): void {
  const targetKey = location.kind === 'workspace' ? `ws:${location.id}` : location.id
  if (typeof w().startProjectNewChat === 'function') {
    w().startProjectNewChat(targetKey)
    return
  }
  if (location.kind === 'project') {
    void w().klaus?.projects?.setActive?.(location.id)
  }
}

export function readModelPaletteSnapshot(): MainModelPaletteSnapshot | null {
  return getMainModelPaletteBridge()?.getSnapshot() ?? null
}

export function readModelPaletteOptions(onSelectModel: (value: string) => void): CommandMenuOption[] {
  const snapshot = readModelPaletteSnapshot()
  if (!snapshot || snapshot.disabled || snapshot.loading) return []
  return snapshot.models.map(item => ({
    id: item.value,
    label: item.label,
    description: !item.available
      ? (item.reason || commandMenuExtText('cm_unavailable_tag'))
      : item.active
        ? commandMenuExtText('cm_current_tag')
        : item.description,
    keywords: [item.value, item.description ?? ''].filter(Boolean),
    icon: 'sparkle',
    active: item.active,
    disabled: !item.available,
    select: () => {
      if (!item.available) return
      onSelectModel(item.value)
    },
  }))
}

export function readThinkingPaletteOptions(onSelectThinking: (level: string) => void): CommandMenuOption[] {
  const snapshot = readModelPaletteSnapshot()
  if (!snapshot || snapshot.disabled || snapshot.loading) return []
  return snapshot.thinkingLevels.map(level => ({
    id: level.value,
    label: level.label,
    description: level.active ? commandMenuExtText('cm_current_tag') : undefined,
    keywords: [level.value, level.label],
    icon: 'plan',
    active: level.active,
    select: () => onSelectThinking(level.value),
  }))
}

export function readThemePaletteOptions(onSelectTheme: (choice: ThemeChoice) => void): CommandMenuOption[] {
  const active = currentThemeChoice()
  const entries: Array<{ id: ThemeChoice; label: string; desc: string; icon: string; keywords: string[] }> = [
    {
      id: 'system',
      label: commandMenuExtText('cm_theme_system'),
      desc: commandMenuExtText('cm_theme_system_desc'),
      icon: 'chat-theme-choice-2',
      keywords: ['system', 'auto', 'appearance', 'theme', '系统', '自动', '主题'],
    },
    {
      id: 'light',
      label: commandMenuExtText('cm_theme_light'),
      desc: commandMenuExtText('cm_theme_light_desc'),
      icon: 'chat-theme-choice-3',
      keywords: ['light', 'day', 'appearance', 'theme', '浅色', '明亮', '主题'],
    },
    {
      id: 'dark',
      label: commandMenuExtText('cm_theme_dark'),
      desc: commandMenuExtText('cm_theme_dark_desc'),
      icon: 'chat-theme-choice',
      keywords: ['dark', 'night', 'appearance', 'theme', '深色', '暗色', '主题'],
    },
  ]
  return entries.map(entry => ({
    id: entry.id,
    label: entry.label,
    description: active === entry.id ? commandMenuExtText('cm_current_tag') : entry.desc,
    keywords: entry.keywords,
    icon: entry.icon,
    active: active === entry.id,
    select: () => onSelectTheme(entry.id),
  }))
}

export interface QuickActionsContext {
  newChat(): void
  openFolder(): void
  enterMode(mode: CommandMenuMode): void
  modelSnapshot: MainModelPaletteSnapshot | null
  themeChoice: ThemeChoice
  keybindingActions?: Record<string, (() => void) | undefined>
  canSwitchTheme: boolean
}

export function buildQuickActionCommands(ctx: QuickActionsContext): CommandMenuCommand[] {
  const kb = ctx.keybindingActions ?? (typeof window !== 'undefined' ? (w().klausKeybindingActions as Record<string, (() => void) | undefined> | undefined) : undefined)
  const actions: CommandMenuCommand[] = [
    {
      id: 'newChat',
      title: t('command_menu_new_chat'),
      keywords: ['new chat', 'conversation', '新建对话', '新聊天'],
      icon: 'edit',
      run: () => ctx.newChat(),
    },
  ]

  const hasModels = Boolean(ctx.modelSnapshot && !ctx.modelSnapshot.disabled && !ctx.modelSnapshot.loading && ctx.modelSnapshot.models.length > 0)
  if (hasModels) {
    actions.push({
      id: 'switchModel',
      title: commandMenuExtText('cm_action_switch_model'),
      subtitle: ctx.modelSnapshot?.currentModelLabel || undefined,
      keywords: ['model', 'switch model', 'llm', '模型', '切换模型'],
      icon: 'sparkle',
      opensSubView: true,
      run: () => ctx.enterMode('model'),
    })
  }

  const hasThinking = Boolean(ctx.modelSnapshot && !ctx.modelSnapshot.disabled && !ctx.modelSnapshot.loading && ctx.modelSnapshot.thinkingLevels.length > 0)
  if (hasThinking) {
    actions.push({
      id: 'thinkingLevel',
      title: commandMenuExtText('cm_action_thinking_level'),
      subtitle: ctx.modelSnapshot?.currentThinkingLabel || undefined,
      keywords: ['thinking', 'reasoning', 'effort', '思考', '推理', '深度'],
      icon: 'plan',
      opensSubView: true,
      run: () => ctx.enterMode('thinking'),
    })
  }

  if (typeof kb?.newProject === 'function') {
    actions.push({
      id: 'newProject',
      title: commandMenuExtText('cm_action_new_project'),
      keywords: ['new project', 'add project', 'workspace', '新建项目', '添加项目'],
      icon: 'chat-project-add',
      run: () => kb.newProject?.(),
    })
  }

  actions.push(
    {
      id: 'openFolder',
      title: t('command_menu_open_folder'),
      keywords: ['open folder', 'directory', '打开文件夹', '目录'],
      icon: 'folder-open',
      run: () => ctx.openFolder(),
    },
    {
      id: 'searchFiles',
      title: t('command_menu_search_files'),
      keywords: ['search files', 'find file', '搜索文件'],
      icon: 'search',
      opensSubView: true,
      run: () => ctx.enterMode('files'),
    },
  )

  if (ctx.canSwitchTheme) {
    actions.push({
      id: 'appearanceTheme',
      title: commandMenuExtText('cm_action_theme'),
      subtitle: themeChoiceLabel(ctx.themeChoice),
      keywords: ['theme', 'appearance', 'dark', 'light', 'system', '主题', '外观', '深色', '浅色'],
      icon: ctx.themeChoice === 'dark' ? 'chat-theme-choice' : ctx.themeChoice === 'light' ? 'chat-theme-choice-3' : 'chat-theme-choice-2',
      opensSubView: true,
      run: () => ctx.enterMode('theme'),
    })
  }

  if (typeof kb?.toggleSidebar === 'function') {
    actions.push({
      id: 'toggleSidebar',
      title: commandMenuExtText('cm_action_toggle_sidebar'),
      keywords: ['sidebar', 'toggle sidebar', 'navigation', '侧边栏', '折叠'],
      icon: 'workspace',
      run: () => kb.toggleSidebar?.(),
    })
  }

  if (typeof kb?.toggleWorkPanel === 'function') {
    actions.push({
      id: 'toggleWorkPanel',
      title: commandMenuExtText('cm_action_toggle_work_panel'),
      keywords: ['panel', 'work panel', 'right panel', '工作面板', '右侧面板'],
      icon: 'terminal',
      run: () => kb.toggleWorkPanel?.(),
    })
  }

  if (typeof kb?.settings === 'function') {
    actions.push({
      id: 'openSettings',
      title: commandMenuExtText('cm_action_open_settings'),
      keywords: ['settings', 'preferences', '设置', '偏好'],
      icon: 'manage',
      run: () => kb.settings?.(),
    })
  }

  if (typeof kb?.keyboardShortcuts === 'function') {
    actions.push({
      id: 'keyboardShortcuts',
      title: commandMenuExtText('cm_action_keyboard_shortcuts'),
      keywords: ['shortcuts', 'keybindings', 'hotkeys', '快捷键'],
      icon: 'code',
      run: () => kb.keyboardShortcuts?.(),
    })
  }

  if (typeof kb?.newWindow === 'function') {
    actions.push({
      id: 'newWindow',
      title: windowRestoreText('cm_action_new_window'),
      keywords: ['new window', 'window', 'open window', '新建窗口', '新窗口'],
      icon: 'resource-external',
      run: () => kb.newWindow?.(),
    })
  }

  if (typeof kb?.reopenClosedWindow === 'function') {
    actions.push({
      id: 'reopenClosedWindow',
      title: windowRestoreText('cm_action_reopen_closed_window'),
      keywords: ['reopen', 'restore', 'closed window', 'closed tab', 'undo close', '恢复', '已关闭窗口', '重新打开', '浏览器标签'],
      icon: 'import-history',
      run: () => kb.reopenClosedWindow?.(),
    })
  }

  return actions
}
