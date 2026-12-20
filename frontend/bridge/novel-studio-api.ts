// Isolated bridge for the novel-studio WebContentsView: exposes only bounded novel workbench actions.
export interface NovelStudioRuntimeAction {
  type:
    | 'ready'
    | 'error'
    | 'load'
    | 'refresh'
    | 'scaffold'
    | 'select-chapter'
    | 'save-chapter'
    | 'create-chapter'
    | 'set-chapter-status'
    | 'ignore-prose-hit'
    | 'prose-stats'
    | 'copy-chapter'
    | 'export-preview'
    | 'export-copy'
    | 'export-file'
    | 'chat-prompt'
    | 'open-in-files'
    | 'open-changes'
  [key: string]: unknown
}

export interface NovelStudioHostSurface {
  action(action: NovelStudioRuntimeAction): Promise<unknown>
}

export function createNovelStudioHostSurface(
  call: (channel: string, args: unknown) => Promise<unknown>,
): NovelStudioHostSurface {
  return {
    action: action => call('novel-studio:runtime-action', { action }),
  }
}

export interface NovelStudioBounds { x: number; y: number; width: number; height: number }
export interface NovelStudioOpenPayload { requestId?: string; id: string; title?: string; sessionId: string }
export interface NovelStudioHostActionPayload {
  kind: 'chat-prompt' | 'open-in-files' | 'open-changes'
  sessionId: string
  id: string
  prompt?: string
  path?: string
  relativePath?: string
}
export interface NovelStudioListRow { id: string; title: string }
export interface NovelStudioPanelReply { ok?: boolean; error?: string }

export interface NovelStudioPanelApi {
  list(sessionId: string): Promise<{ novelWorkspaces: NovelStudioListRow[]; error?: string }>
  open(id: string, sessionId: string): Promise<NovelStudioPanelReply>
  panelShow(id: string, sessionId: string, bounds: NovelStudioBounds): Promise<NovelStudioPanelReply>
  panelSetBounds(bounds: NovelStudioBounds): Promise<NovelStudioPanelReply>
  panelHide(): Promise<unknown>
  panelClose(): Promise<unknown>
  onOpenPanel(cb: (payload: NovelStudioOpenPayload) => void): unknown
  onHostAction(cb: (payload: NovelStudioHostActionPayload) => void): unknown
  openResult(requestId: string, ok: boolean, error?: string): Promise<unknown>
}
