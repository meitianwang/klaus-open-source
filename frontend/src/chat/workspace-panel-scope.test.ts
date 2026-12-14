import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { Window } from 'happy-dom'

const browser = new Window({ url: 'https://example.test' })
const globals = new Map<string, PropertyDescriptor | undefined>()
let panel: typeof import('./workspace-panel')
const root = '/workspace/project-a', scope = `__draft_project__:${root}`, path = `${root}/file.txt`
const calls: string[] = [], reads: string[] = []
const tree = [{ path, name: 'file.txt', isDir: false }]
const payload = { root, roots: [root], tree }
let project: string | null = root, group: string | null = null
let list = async (_id: string) => payload
let authorizePreview = async (_id: string, file: string): Promise<{ ok?: boolean; filePath?: string; error?: string }> => ({ ok: true, filePath: file })
let fileUrl = async (_id: string, file: string): Promise<{ ok?: boolean; url?: string; error?: string }> => ({ ok: true, url: `klaus-media://file/initial-${encodeURIComponent(file)}` })
let readArtifact = async (id: string, _file: string): Promise<{ ok?: boolean; content?: string; error?: string; mtimeMs?: number; readonly?: boolean; truncated?: boolean; binary?: boolean }> => {
  reads.push(id)
  return { ok: true, content: 'fixture' }
}
const unwatched: Array<{ sessionId: string; path: string; previewPath?: string }> = []
let host: HTMLElement
let fileBody: HTMLElement
let revealBtn: HTMLButtonElement
const context = browser as unknown as { currentSessionId: string | null; klaus: unknown }
let starts = 0

beforeAll(async () => {
  for (const key of new Set([...Object.getOwnPropertyNames(browser).filter(key => /^(HTML|SVG|Media)/.test(key)), 'window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAudioElement', 'HTMLTemplateElement', 'HTMLStyleElement', 'Document', 'DocumentFragment', 'ShadowRoot', 'CustomEvent', 'Event', 'Element', 'Node', 'MutationObserver', 'ResizeObserver', 'customElements', 'CSSStyleSheet', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    const value = key === 'window' ? browser : Reflect.get(browser, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(browser) : value })
  }
  ;(browser.HTMLCanvasElement.prototype as unknown as { getContext: unknown }).getContext = () => ({ font: '', measureText: () => ({ width: 8 }) })
  context.currentSessionId = null
  context.klaus = {
    session: { new: () => { starts++; throw new Error('Unexpected session creation') } },
    workspace: { list: (id: string) => { calls.push(id); return list(id) } },
    artifacts: { authorizePreview: (id: string, file: string) => authorizePreview(id, file),
      unwatchPreview: async (sessionId: string, file: string, previewPath?: string) => {
        unwatched.push({ sessionId, path: file, previewPath })
        return { ok: true }
      },
      fileUrl: (id: string, file: string) => fileUrl(id, file),
      read: (id: string, file: string) => readArtifact(id, file) },
  }
  host = document.body.appendChild(document.createElement('div'))
  fileBody = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'workspace-file-body' }))
  revealBtn = document.body.appendChild(Object.assign(document.createElement('button'), { id: 'workspace-file-reveal' }))
  panel = await import('./workspace-panel')
  panel.initWorkspacePanel({
    draftProjectWorkdir: () => project, draftWorkspaceId: () => group,
    expectedRootsForScope: () => [root], artifactsList: () => host,
    artifactsPanel: () => null, rememberWorkspaceRoot: () => {},
    hideBtwPanel: () => {}, setCurrentNonChatView: () => {},
    openArtifactsPanel: () => {}, setArtifactsPanelMode: () => {},
    syncArtifactsToggleVisibility: () => {}, syncTopModeButtons: () => {},
    renderSessionList: () => {},
  } as unknown as Parameters<typeof panel.initWorkspacePanel>[0])
})

beforeEach(() => {
  context.currentSessionId = null
  project = root
  group = null
  list = async () => payload
  authorizePreview = async (_id, file) => ({ ok: true, filePath: file })
  fileUrl = async (_id, file) => ({ ok: true, url: `klaus-media://file/initial-${encodeURIComponent(file)}` })
  readArtifact = async (id, _file) => { reads.push(id); return { ok: true, content: 'fixture' } }
  unwatched.length = 0
  panel.hideWorkspaceMainView()
  fileBody.innerHTML = ''
})

afterAll(() => {
  panel?.hideWorkspaceMainView()
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('draft file browsing and reading do not create conversations', async () => {
  await panel.loadWorkspace(null)
  await panel.loadWorkspaceFile(path)
  expect(calls.at(-1)).toBe(scope)
  expect(reads.at(-1)).toBe(scope)
  group = 'group'
  list = async () => ({ ...payload, roots: [root, '/workspace/project-b'] })
  await panel.loadWorkspace(null)
  expect(calls.at(-1)).toBe('__draft_workspace__:group')
  expect(starts).toBe(0)
  group = null
  list = async () => payload
})

test('same-root switches preserve the mounted tree and reject stale responses', async () => {
  await panel.loadWorkspace(null)
  const mounted = host.firstElementChild
  expect(mounted?.classList.contains('workspace-tree-filter')).toBe(true)
  let finish!: (value: typeof payload) => void
  list = id => id === 'first' ? new Promise(resolve => { finish = resolve }) : Promise.resolve(payload)
  context.currentSessionId = 'first'
  const stale = panel.loadWorkspace('first')
  expect(host.firstElementChild === mounted).toBe(true)
  context.currentSessionId = 'second'
  await panel.loadWorkspace('second')
  await panel.loadWorkspaceFile(path)
  expect(reads.at(-1)).toBe('second')
  finish({ ...payload, root: '/workspace/stale', roots: ['/workspace/stale'] })
  await stale
  expect(host.firstElementChild === mounted).toBe(true)
  context.currentSessionId = null
  await panel.loadWorkspace(null)
  expect(host.firstElementChild === mounted).toBe(true)
})

test('no scope shows the localized empty state without a list request', async () => {
  project = null
  const count = calls.length
  await panel.loadWorkspace(null)
  expect(host.textContent).toContain('Choose a project, workspace, or conversation')
  expect(calls).toHaveLength(count)
})

test('an unsent submission browses its pending project without creating a conversation', async () => {
  const pending = { workdir: '/workspace/pending' }
  project = pending.workdir
  list = async () => ({ ...payload, root: project!, roots: [project!] })
  await panel.loadWorkspace(null)
  expect(calls.at(-1)).toBe(`__draft_project__:${pending.workdir}`)
  expect(starts).toBe(0)
})

test('a stale cached video capability URL refreshes once on media error instead of claiming unsupported codec', async () => {
  context.currentSessionId = 'media-session-refresh'
  const videoPath = `${root}/clip.mp4`
  let grants = 0
  fileUrl = async () => ({ ok: true, url: `klaus-media://file/token-${++grants}` })
  await panel.loadWorkspaceFile(videoPath)
  const initial = fileBody.querySelector('video')
  expect(initial?.getAttribute('src')).toBe('klaus-media://file/token-1')

  // Simulate switching back to the cached tab after its initial capability token expired.
  fileBody.innerHTML = ''
  await panel.loadWorkspaceFile(videoPath)
  const cached = fileBody.querySelector('video')
  expect(cached?.getAttribute('src')).toBe('klaus-media://file/token-1')
  cached?.onerror?.(new Event('error'))
  await new Promise(resolve => setTimeout(resolve, 10))

  const recovered = fileBody.querySelector('video')
  expect(grants).toBe(2)
  expect(recovered?.getAttribute('src')).toBe('klaus-media://file/token-2')
  expect(fileBody.textContent).not.toContain('Built-in playback is not available for .mp4 media')
})

test('a deleted cached video reports missing file instead of unsupported codec', async () => {
  context.currentSessionId = 'media-session-missing'
  const videoPath = `${root}/removed.mp4`
  fileUrl = async () => ({ ok: true, url: 'klaus-media://file/token-live' })
  await panel.loadWorkspaceFile(videoPath)
  const video = fileBody.querySelector('video')
  expect(video).not.toBeNull()

  authorizePreview = async () => ({ ok: false, error: 'file not found' })
  video?.onerror?.(new Event('error'))
  await new Promise(resolve => setTimeout(resolve, 10))

  expect(fileBody.querySelector('video')).toBeNull()
  expect(fileBody.textContent).toContain('File no longer exists')
  expect(fileBody.textContent).not.toContain('Built-in playback is not available for .mp4 media')
})

test('an undecodable media stream with a still-valid capability renders the unsupported codec card without looping', async () => {
  context.currentSessionId = 'media-session-codec'
  const videoPath = `${root}/undecodable.mp4`
  let grants = 0
  fileUrl = async () => {
    grants++
    return { ok: true, url: 'klaus-media://file/token-valid' }
  }
  await panel.loadWorkspaceFile(videoPath)
  const video = fileBody.querySelector('video')
  expect(video?.getAttribute('src')).toBe('klaus-media://file/token-valid')

  video?.onerror?.(new Event('error'))
  await new Promise(resolve => setTimeout(resolve, 10))

  expect(grants).toBe(2)
  expect(fileBody.querySelector('video')).toBeNull()
  expect(fileBody.textContent).toContain('Built-in playback is not available for .mp4 media')
})

test('remote device conversations load workspace files and images without local authorizePreview and hide local file-manager reveal', async () => {
  const remoteSessionId = 'device:host-win-1:remote-sess-1'
  context.currentSessionId = remoteSessionId
  authorizePreview = async () => {
    throw new Error('This action is available on this computer, not on a remote computer.')
  }
  fileUrl = async (id, file) => ({
    ok: true,
    url: `klaus-media://remote/tok-1/file?session=${encodeURIComponent(id)}&file=${encodeURIComponent(file)}`,
  })

  await panel.loadWorkspaceFile('C:/tmp/vc_stinger_inspect/notes.txt')
  expect(reads.at(-1)).toBe(remoteSessionId)
  expect(revealBtn.hidden).toBe(true)

  await panel.loadWorkspaceFile('C:/tmp/vc_stinger_inspect/test_3d_v2.jpg')
  const img = fileBody.querySelector('img')
  expect(img).not.toBeNull()
  expect(img?.getAttribute('src')).toContain('klaus-media://remote/tok-1/file')
  expect(revealBtn.hidden).toBe(true)

  panel.openWorkspaceImageTab({
    src: 'klaus-media://remote-source/host-win-1/C%3A%2Ftmp%2Fvc_stinger_inspect%2Ftest_3d_v2.jpg?s=remote-sess-1',
    path: 'C:/tmp/vc_stinger_inspect/test_3d_v2.jpg',
    sessionId: remoteSessionId,
    name: 'test_3d_v2.jpg',
  })
  expect(revealBtn.hidden).toBe(true)

  // Local conversations continue revealing in the local file manager.
  context.currentSessionId = 'local-session-1'
  authorizePreview = async (_id, file) => ({ ok: true, filePath: file })
  await panel.loadWorkspaceFile(`${root}/local.txt`)
  expect(revealBtn.hidden).toBe(false)
  await new Promise(resolve => setTimeout(resolve, 30))
})

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('re-clicking an open outside-workspace Markdown link reloads updated disk content and jumps to the target line', async () => {
  const { EditorView } = await import('@codemirror/view')
  context.currentSessionId = 'bot-refresh-link'
  const docPath = '/outside/scripts/script.md'
  let diskContent = '# Version 1\nLine 2\nLine 3\nLine 4'
  let diskMtime = 100
  let readCount = 0
  readArtifact = async (id, _file) => {
    reads.push(id)
    readCount++
    return { ok: true, content: diskContent, mtimeMs: diskMtime, readonly: false, truncated: false, binary: false }
  }

  panel.openWorkspaceFilePath(docPath)
  await waitUntil(() => Boolean(fileBody.querySelector('.cm-editor')))
  const firstView = EditorView.findFromDOM(fileBody.querySelector('.cm-editor') as HTMLElement)
  expect(firstView?.state.sliceDoc()).toBe(diskContent)
  expect(readCount).toBe(1)

  // Overwrite the file externally and click a link pointing to line 10.
  diskContent = Array.from({ length: 15 }, (_, idx) => `Updated line ${idx + 1}`).join('\n')
  diskMtime = 200
  panel.openWorkspaceFilePath(docPath, { line: 10 })
  await waitUntil(() => readCount === 2 && firstView?.state.sliceDoc() === diskContent)
  const activeLine = firstView!.state.doc.lineAt(firstView!.state.selection.main.head).number
  expect(activeLine).toBe(10)
})

test('background workspace:changed marks off-screen tabs stale and reloads fresh content upon switching back', async () => {
  const { EditorView } = await import('@codemirror/view')
  context.currentSessionId = 'bot-bg-a'
  const docPath = '/outside/scripts/bg-doc.md'
  let diskContent = '# Original content'
  let diskMtime = 100
  let readCount = 0
  readArtifact = async (id, _file) => {
    reads.push(id)
    readCount++
    return { ok: true, content: diskContent, mtimeMs: diskMtime, readonly: false, truncated: false, binary: false }
  }

  panel.openWorkspaceFilePath(docPath)
  await waitUntil(() => Boolean(fileBody.querySelector('.cm-editor')))
  expect(readCount).toBe(1)

  // Switch away from the Files view and move to another conversation while disk updates.
  panel.hideWorkspaceMainView()
  context.currentSessionId = 'bot-bg-b'
  diskContent = '# Updated while off-screen'
  diskMtime = 250
  panel.handleWorkspaceChangeEvent({
    type: 'workspace:changed',
    sessionId: 'bot-bg-a',
    events: [{ kind: 'change', path: docPath }],
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(readCount).toBe(1)

  // Return to the original conversation and reopen the Files view.
  context.currentSessionId = 'bot-bg-a'
  panel.showWorkspaceMainView({ openPanel: true })
  await waitUntil(() => readCount === 2 && Boolean(fileBody.querySelector('.cm-editor')))
  const view = EditorView.findFromDOM(fileBody.querySelector('.cm-editor') as HTMLElement)
  expect(view?.state.sliceDoc()).toBe('# Updated while off-screen')
})

test('dirty editable tabs preserve unsaved edits on external overwrite and disk deletion', async () => {
  const { EditorView } = await import('@codemirror/view')
  context.currentSessionId = 'bot-dirty-guard'
  const docPath = '/outside/scripts/dirty-doc.md'
  let diskContent = '# Initial draft'
  let diskMtime = 100
  let missing = false
  let readCount = 0
  authorizePreview = async (_id, file) => missing ? { ok: false, error: 'file not found' } : { ok: true, filePath: file }
  readArtifact = async (id, _file) => {
    reads.push(id)
    readCount++
    if (missing) return { ok: false, error: 'file not found' }
    return { ok: true, content: diskContent, mtimeMs: diskMtime, readonly: false, truncated: false, binary: false }
  }

  panel.openWorkspaceFilePath(docPath)
  await waitUntil(() => Boolean(fileBody.querySelector('.cm-editor')))
  const view = EditorView.findFromDOM(fileBody.querySelector('.cm-editor') as HTMLElement)!
  // Simulate user editing the document in place without saving yet.
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '# User unsaved local edits' } })
  expect(view.state.sliceDoc()).toBe('# User unsaved local edits')

  // External disk overwrite arrives: must NOT overwrite user edits, and must show external-change notice.
  diskContent = '# External worker overwrite'
  diskMtime = 200
  panel.handleWorkspaceChangeEvent({
    type: 'workspace:changed',
    sessionId: 'bot-dirty-guard',
    events: [{ kind: 'change', path: docPath }],
  })
  await waitUntil(() => readCount === 2)
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(view.state.sliceDoc()).toBe('# User unsaved local edits')
  const notice = fileBody.previousElementSibling as HTMLElement | null
  expect(notice?.getAttribute('role')).toBe('status')
  expect(notice?.hidden).toBe(false)
  expect(notice?.querySelectorAll('button').length).toBe(2)

  // File disappears on disk while still dirty: editor stays mounted with local edits intact.
  missing = true
  panel.handleWorkspaceChangeEvent({
    type: 'workspace:changed',
    sessionId: 'bot-dirty-guard',
    events: [{ kind: 'unlink', path: docPath }],
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(fileBody.querySelector('.cm-editor')).not.toBeNull()
  expect(view.state.sliceDoc()).toBe('# User unsaved local edits')
  expect(notice?.hidden).toBe(false)
})

test('closing a tab releases its preview watcher and window focus refreshes active local tabs only', async () => {
  const { EditorView } = await import('@codemirror/view')
  context.currentSessionId = 'bot-focus-close'
  const docPath = '/outside/scripts/focus-doc.md'
  let diskContent = '# Focus v1'
  let diskMtime = 100
  let readCount = 0
  readArtifact = async (id, _file) => {
    reads.push(id)
    readCount++
    return { ok: true, content: diskContent, mtimeMs: diskMtime, readonly: false, truncated: false, binary: false }
  }

  panel.openWorkspaceFilePath(docPath)
  await waitUntil(() => Boolean(fileBody.querySelector('.cm-editor')))
  const view = EditorView.findFromDOM(fileBody.querySelector('.cm-editor') as HTMLElement)!
  expect(view.state.sliceDoc()).toBe('# Focus v1')

  // Window refocus revalidates the visible local tab.
  diskContent = '# Focus v2'
  diskMtime = 200
  window.dispatchEvent(new Event('focus'))
  await waitUntil(() => readCount === 2 && view.state.sliceDoc() === '# Focus v2')

  // Closing the tab notifies the host to release its directory watcher.
  const closed = await panel.closeWorkspaceTab(docPath, { skipDirtyPrompt: true })
  expect(closed).toBe(true)
  expect(unwatched).toEqual([{ sessionId: 'bot-focus-close', path: docPath, previewPath: docPath }])

  // Remote device tabs are NOT re-read on every window focus event.
  const remoteSessionId = 'device:host-win-1:remote-focus-sess'
  context.currentSessionId = remoteSessionId
  let remoteReads = 0
  readArtifact = async (id, _file) => {
    reads.push(id)
    remoteReads++
    return { ok: true, content: 'remote v1', mtimeMs: 100, readonly: true }
  }
  panel.openWorkspaceFilePath('C:/tmp/remote-doc.md')
  await waitUntil(() => remoteReads === 1)
  await new Promise(resolve => setTimeout(resolve, 450))
  window.dispatchEvent(new Event('focus'))
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(remoteReads).toBe(1)
})
