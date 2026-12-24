import { tt } from '../app/i18n'
import { showToast } from '../app/ui-shared'
import type { AgentTask } from './engine-events'
import {
  getSessionStream,
  loadSessionHistory,
  prepareSubagentStream,
} from './stream-store'
import { subagentAvatarHtml } from './subagent-avatar'
import { paintSubagentModel } from './subagent-model'
import { navigateToSubagentConversation } from './subagent-navigation'
import { mountReactTranscript, unmountReactTranscript } from './transcript'
import { captureTranscriptViewport, transcriptViewportState } from './transcript/viewport-state'
import {
  TranscriptScrollController,
  registerTranscriptScrollController,
} from './transcript-scroll-controller'

export interface SubagentTranscriptViewDeps {
  getTasksBySession: () => Map<string, Record<string, AgentTask>>
  subagentDisplayName: (taskId: string, task: AgentTask) => string
  subagentDisplayStatus: (task: AgentTask) => string
  subagentConversationId: (taskId: string, task: AgentTask) => string
  subagentTaskText: (task: AgentTask) => string
  fetchAgentSnapshot: (sessionId: string) => Promise<any>
  fetchAgentHistory: (sessionId: string, agentId: string) => Promise<{ messages?: any[] } | null>
  mergeAgentTasks: (sessionId: string, tasks: any) => void
  markAgentRead: (sessionId: string, taskId: string) => void
  openArtifactsPanel: (mode: string) => void
  notifySubagentsChanged: () => void
}

export function createSubagentTranscriptViewController(deps: SubagentTranscriptViewDeps) {
  let activeSubagentTaskId: string | null = null
  let viewingAgentTaskId: string | null = null
  let viewingAgentSessionId: string | null = null
  let teammateRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let teammateScrollController: TranscriptScrollController | null = null

  function paintSubAgentBanner(taskId: string, task: AgentTask | null) {
    const avatarEl = document.getElementById('subagent-panel-avatar')
    const titleEl = document.getElementById('subagent-panel-title')
    const descriptionEl = document.getElementById('subagent-panel-description')
    const modelEl = document.getElementById('subagent-panel-model')
    const name = task ? deps.subagentDisplayName(taskId, task) : ''
    if (avatarEl) {
      const status = task ? deps.subagentDisplayStatus(task) : ''
      const avatarKey = task ? `${task.avatarId ?? ''}:${deps.subagentConversationId(taskId, task)}:${status}` : ''
      if (avatarEl.dataset.avatarKey !== avatarKey) {
        avatarEl.dataset.avatarKey = avatarKey
        avatarEl.innerHTML = task
          ? subagentAvatarHtml(task.avatarId, 24, status, deps.subagentConversationId(taskId, task))
          : ''
      }
    }
    if (titleEl) titleEl.textContent = name
    if (descriptionEl) {
      const description = task ? deps.subagentTaskText(task) : ''
      descriptionEl.textContent = description.replace(/\s+/g, ' ').trim() === name ? '' : description
    }
    if (modelEl) paintSubagentModel(modelEl, task)
  }

  function updateTeammateBanner() {
    const taskId = viewingAgentTaskId
    const sessionId = viewingAgentSessionId
    if (!taskId || !sessionId) return
    const task = (deps.getTasksBySession().get(sessionId) || {})[taskId] || null
    paintSubAgentBanner(taskId, task)
  }

  function cancelTeammateViewRefresh() {
    if (!teammateRefreshTimer) return
    clearTimeout(teammateRefreshTimer)
    teammateRefreshTimer = null
  }

  async function refreshTeammateView() {
    const taskId = viewingAgentTaskId
    const sessionId = viewingAgentSessionId
    if (!taskId || !sessionId) return
    const task = (deps.getTasksBySession().get(sessionId) || {})[taskId]
    const subEl = document.getElementById('subagent-messages')
    if (!task || !subEl) return
    paintSubAgentBanner(taskId, task)
    const streamId = prepareSubagentStream(sessionId, taskId, task)
    mountReactTranscript(streamId, subEl, { readOnly: true, contextSessionId: sessionId })
    if (getSessionStream(streamId).history === null || getSessionStream(streamId).historyStale) {
      await loadSessionHistory(streamId)
    }
  }

  function scheduleTeammateViewRefresh(sessionId: string) {
    if (!viewingAgentTaskId || sessionId !== viewingAgentSessionId || teammateRefreshTimer) return
    teammateRefreshTimer = setTimeout(() => {
      teammateRefreshTimer = null
      void refreshTeammateView()
    }, 100)
  }

  async function enterTeammateView(taskId: string) {
    const sessionId = window.currentSessionId || ''
    const task = (deps.getTasksBySession().get(sessionId) || {})[taskId]
    if (!task) return
    viewingAgentTaskId = taskId
    viewingAgentSessionId = sessionId
    cancelTeammateViewRefresh()
    paintSubAgentBanner(taskId, task)
    const subEl = document.getElementById('subagent-messages')
    if (!subEl) return
    subEl.setAttribute('data-klaus-tooltips', 'off')
    const streamId = prepareSubagentStream(sessionId, taskId, task)
    captureTranscriptViewport(subEl)
    unmountReactTranscript(subEl)
    subEl.innerHTML = ''
    if (!teammateScrollController) {
      teammateScrollController = new TranscriptScrollController({ scrollEl: subEl })
      registerTranscriptScrollController(teammateScrollController)
    }
    teammateScrollController.resetForConversation(transcriptViewportState(streamId)?.distanceFromBottomPx ?? 0)
    mountReactTranscript(streamId, subEl, { readOnly: true, contextSessionId: sessionId })
    await loadSessionHistory(streamId)
  }

  function exitTeammateView() {
    if (!viewingAgentTaskId) return
    viewingAgentTaskId = null
    viewingAgentSessionId = null
    cancelTeammateViewRefresh()
    const subEl = document.getElementById('subagent-messages')
    if (subEl) {
      unmountReactTranscript(subEl)
      subEl.innerHTML = ''
    }
    paintSubAgentBanner('', null)
  }

  async function activateSubagent(taskId: string) {
    const sessionId = window.currentSessionId || ''
    const task = (deps.getTasksBySession().get(sessionId) || {})[taskId]
    if (!task) return
    activeSubagentTaskId = taskId
    deps.markAgentRead(sessionId, taskId)
    deps.openArtifactsPanel('subagent')
    await enterTeammateView(taskId)
  }

  function openSubagent(taskId: string) {
    const sessionId = window.currentSessionId || ''
    const task = (deps.getTasksBySession().get(sessionId) || {})[taskId]
    if (!task) return
    const title = deps.subagentDisplayName(taskId, task)
    const tabs = window.KlausPanelTabs as any
    if (tabs?.openSubagent) {
      void tabs.openSubagent(taskId, title)
      return
    }
    void activateSubagent(taskId)
  }

  function openSubagentConversation(conversationId: string) {
    return navigateToSubagentConversation(conversationId, {
      selectedSessionId: () => window.currentSessionId || '',
      tasks: sessionId => deps.getTasksBySession().get(sessionId) || {},
      snapshot: sessionId => deps.fetchAgentSnapshot(sessionId),
      merge: deps.mergeAgentTasks,
      open: openSubagent,
      unavailable: () => showToast(tt('subagent_conversation_unavailable')),
    })
  }

  function closeSubagent(taskId: string) {
    if (activeSubagentTaskId !== taskId) return
    activeSubagentTaskId = null
    exitTeammateView()
  }

  function closeAllSubagentTabs() {
    activeSubagentTaskId = null
    exitTeammateView()
    window.KlausPanelTabs?.clearSubagents?.()
    deps.notifySubagentsChanged()
  }

  function remapTaskAliases(sessionId: string, aliases: Record<string, string>) {
    if (activeSubagentTaskId) activeSubagentTaskId = aliases[activeSubagentTaskId] || activeSubagentTaskId
    if (viewingAgentSessionId === sessionId && viewingAgentTaskId) {
      viewingAgentTaskId = aliases[viewingAgentTaskId] || viewingAgentTaskId
    }
  }

  function registerGlobalPanel() {
    ;(window as any).KlausSubagentPanel = {
      activateByTaskId: (taskId: string) => activateSubagent(taskId),
      closeByTaskId: (taskId: string) => closeSubagent(taskId),
      getActiveTaskId: () => activeSubagentTaskId,
      listTasks: () => Object.entries(deps.getTasksBySession().get(window.currentSessionId || '') || {}),
      getTask: (taskId: string) => (deps.getTasksBySession().get(window.currentSessionId || '') || {})[taskId] || null,
      getTaskByConversationId: (conversationId: string) => {
        const tasks = deps.getTasksBySession().get(window.currentSessionId || '') || {}
        const entry = Object.entries(tasks).find(([taskId, task]) => deps.subagentConversationId(taskId, task) === conversationId)
        return entry ? { taskId: entry[0], task: entry[1] } : null
      },
      loadTranscript: async (taskId: string) => {
        const sessionId = window.currentSessionId || ''
        const task = (deps.getTasksBySession().get(sessionId) || {})[taskId]
        if (!task) return []
        if (task.messages?.length) return task.messages
        const result = task.agentId ? await deps.fetchAgentHistory(sessionId, task.agentId) : null
        return result?.messages || []
      },
      openByTaskId: (taskId: string) => openSubagent(taskId),
      openByConversationId: (conversationId: string) => openSubagentConversation(conversationId),
    }
  }

  return {
    openSubagent,
    openSubagentConversation,
    activateSubagent,
    closeSubagent,
    closeAllSubagentTabs,
    updateTeammateBanner,
    scheduleTeammateViewRefresh,
    cancelTeammateViewRefresh,
    refreshTeammateView,
    exitTeammateView,
    remapTaskAliases,
    registerGlobalPanel,
  }
}
