import { expect, test } from 'bun:test'

// The lightbox is a DOM overlay while the embedded browser and the Canvas are
// native child views that paint above every HTML layer. Opening the preview
// must ask those runtimes to step aside and closing it must put them back, or
// the page shows through the dimmed backdrop.
type Listener = (event: any) => void

function makeElement(tag: string): any {
  const listeners = new Map<string, Listener[]>()
  const el: any = {
    tagName: tag, className: '', hidden: false, disabled: false, tabIndex: 0, draggable: false,
    style: {}, dataset: {}, textContent: '', innerHTML: '', alt: '', src: '',
    children: [] as any[], parentNode: undefined as any, isConnected: true,
    clientWidth: 800, clientHeight: 600, naturalWidth: 1600, naturalHeight: 1200,
    classList: {
      set: new Set<string>(),
      add(name: string) { this.set.add(name) },
      remove(name: string) { this.set.delete(name) },
      contains(name: string) { return this.set.has(name) },
      toggle(name: string, on?: boolean) {
        const want = on === undefined ? !this.set.has(name) : on
        if (want) this.set.add(name); else this.set.delete(name)
        return want
      },
    },
    setAttribute() {}, removeAttribute() { if ('src' in el) el.src = '' }, getAttribute(name: string) { return name === 'src' ? (el.src || null) : null },
    appendChild(child: any) { el.children.push(child); child.parentNode = el; return child },
    append(...kids: any[]) { for (const kid of kids) el.appendChild(kid) },
    remove() {
      if (!el.parentNode) return
      el.parentNode.children = el.parentNode.children.filter((child: any) => child !== el)
      el.parentNode = undefined
    },
    addEventListener(type: string, cb: Listener) { listeners.set(type, [...(listeners.get(type) || []), cb]) },
    removeEventListener(type: string, cb: Listener) { listeners.set(type, (listeners.get(type) || []).filter(fn => fn !== cb)) },
    dispatch(type: string, extra: Record<string, unknown> = {}) {
      const event = { target: el, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra }
      for (const cb of [...(listeners.get(type) || [])]) cb(event)
    },
    querySelector() { return null }, querySelectorAll() { return [] },
    focus() {}, blur() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
  }
  return el
}

test('the image preview suspends native child views while open and resumes on close', async () => {
  const names = ['window', 'document', 'ResizeObserver'] as const
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const counts = { browserSuspend: 0, browserResume: 0, canvasSuspend: 0, canvasResume: 0, prototypeSuspend: 0, prototypeResume: 0, videoSuspend: 0, videoResume: 0 }
  const body = makeElement('body')
  const documentListeners = new Map<string, Listener[]>()
  const values = {
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      klausSuspendBrowserForOverlay: async () => { counts.browserSuspend++ },
      klausResumeBrowserAfterOverlay: async () => { counts.browserResume++ },
      klausSuspendCanvasForOverlay: async () => { counts.canvasSuspend++ },
      klausResumeCanvasAfterOverlay: async () => { counts.canvasResume++ },
      klausSuspendPrototypeForOverlay: async () => { counts.prototypeSuspend++ },
      klausResumePrototypeAfterOverlay: async () => { counts.prototypeResume++ },
      klausSuspendVideoEditingForOverlay: async () => { counts.videoSuspend++ },
      klausResumeVideoEditingAfterOverlay: async () => { counts.videoResume++ },
    },
    document: {
      body,
      hidden: false,
      activeElement: null,
      createElement: (tag: string) => makeElement(tag),
      querySelector: () => null,
      addEventListener(type: string, cb: Listener) { documentListeners.set(type, [...(documentListeners.get(type) || []), cb]) },
      removeEventListener(type: string, cb: Listener) { documentListeners.set(type, (documentListeners.get(type) || []).filter(fn => fn !== cb)) },
    },
    ResizeObserver: class { observe() {} disconnect() {} },
  }
  try {
    for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: values[name] })
    // A query string gives this suite its own module instance, so its viewer
    // registry cannot leak into sibling suites that import the same module.
    const surface = await import('./image-preview?suite=overlay')
    surface.openImagePreview('https://example.invalid/shot.png', {})
    expect(counts).toEqual({ browserSuspend: 1, browserResume: 0, canvasSuspend: 1, canvasResume: 0, prototypeSuspend: 1, prototypeResume: 0, videoSuspend: 1, videoResume: 0 })
    const overlay = body.children.at(-1)
    expect(overlay?.className).toBe('image-lightbox')
    // Clicking the dimmed backdrop closes the preview.
    overlay.dispatch('click')
    expect(counts).toEqual({ browserSuspend: 1, browserResume: 1, canvasSuspend: 1, canvasResume: 1, prototypeSuspend: 1, prototypeResume: 1, videoSuspend: 1, videoResume: 1 })
    expect(body.children).toHaveLength(0)
    // A later preview suspends again instead of inheriting a stale release.
    surface.openImagePreview('https://example.invalid/second.png', {})
    expect(counts).toEqual({ browserSuspend: 2, browserResume: 1, canvasSuspend: 2, canvasResume: 1, prototypeSuspend: 2, prototypeResume: 1, videoSuspend: 2, videoResume: 1 })
    // Escape reaches the modal viewer's capture-phase key handler and closes too.
    for (const cb of documentListeners.get('keydown') || []) {
      cb({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault() {}, stopPropagation() {}, target: body })
    }
    expect(counts).toEqual({ browserSuspend: 2, browserResume: 2, canvasSuspend: 2, canvasResume: 2, prototypeSuspend: 2, prototypeResume: 2, videoSuspend: 2, videoResume: 2 })
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})

test('remote conversation images reuse loaded thumbnail URLs without local path preflight, omit local reveal, and recover or report remote errors', async () => {
  const names = ['window', 'document', 'ResizeObserver'] as const
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const body = makeElement('body')
  const readCalls: Array<Record<string, unknown>> = []
  let nextReadResult: Record<string, unknown> = { ok: true, url: 'klaus-media://remote/fresh-tok/file' }
  const values = {
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      klaus: {
        media: {
          readImage: async (payload: Record<string, unknown>) => {
            readCalls.push(payload)
            return nextReadResult
          },
          copyImage: async () => ({ ok: true }),
          saveImage: async () => ({ ok: true }),
          revealImage: async () => ({ ok: false }),
        },
      },
    },
    document: {
      body,
      hidden: false,
      activeElement: null,
      createElement: (tag: string) => makeElement(tag),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    ResizeObserver: class { observe() {} disconnect() {} },
  }
  const findNodes = (root: any, match: (node: any) => boolean): any[] => {
    const out: any[] = []
    const visit = (node: any) => {
      if (match(node)) out.push(node)
      for (const child of node.children || []) visit(child)
    }
    visit(root)
    return out
  }
  try {
    for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: values[name] })
    const moduleId = './image-preview?suite=remote'
    const surface = (await import(moduleId)) as typeof import('./image-preview')
    const remoteImage = {
      src: 'klaus-media://remote-source/host-win-1/C%3A%2Ftmp%2Fvc_stinger_inspect%2Ftest_3d_v2.jpg?s=sess-1&v=turn.1',
      path: 'C:/tmp/vc_stinger_inspect/test_3d_v2.jpg',
      sessionId: 'device:host-win-1:sess-1',
      name: 'test_3d_v2.jpg',
    }
    const localImage = {
      src: 'klaus-media://localhost/L3RtcC9hLnBuZw?s=local-1',
      path: '/tmp/a.png',
      sessionId: 'local-1',
      name: 'a.png',
    }

    expect(surface.imageMenuActions(remoteImage, { copy: true, add: true, tab: true })).toEqual(['open', 'add', 'copy', 'save'])
    expect(surface.imageMenuActions(localImage, { copy: true, add: true, tab: true })).toEqual(['open', 'add', 'copy', 'reveal', 'save'])

    const host = makeElement('div')
    const viewer = surface.mountImageViewer(host, [remoteImage], 0)
    const img = findNodes(host, node => node.tagName === 'img')[0]
    const status = findNodes(host, node => node.className === 'image-preview-status')[0]
    const retry = findNodes(host, node => node.className === 'image-preview-retry')[0]

    // Opening a remote image assigns its existing remote-source URL immediately without a local preflight round-trip.
    expect(readCalls).toHaveLength(0)
    expect(img.src).toBe(remoteImage.src)

    // When a stale capability fails once while the remote file still exists, error inspection mints a fresh capability URL automatically.
    img.dispatch('error')
    await Promise.resolve()
    await Promise.resolve()
    expect(readCalls).toHaveLength(1)
    expect(readCalls[0]).toMatchObject({
      sessionId: 'device:host-win-1:sess-1',
      filePath: 'C:/tmp/vc_stinger_inspect/test_3d_v2.jpg',
      inspect: true,
      loadFailed: true,
    })
    expect(img.src).toBe('klaus-media://remote/fresh-tok/file')

    // If the refreshed capability also fails because the remote file was deleted, the viewer reports not-found and exposes explicit retry.
    nextReadResult = { ok: false, reason: 'not-found' }
    img.dispatch('error')
    await Promise.resolve()
    await Promise.resolve()
    expect(status.textContent).toBe(surface.imageFailureText('not-found'))
    expect(retry.hidden).toBe(false)

    // Clicking Retry forces a new remote capability request instead of reusing the failed URL.
    nextReadResult = { ok: true, url: 'klaus-media://remote/recovered-tok/file' }
    retry.dispatch('click')
    await Promise.resolve()
    await Promise.resolve()
    expect(readCalls).toHaveLength(3)
    expect(readCalls[2]).toMatchObject({
      sessionId: 'device:host-win-1:sess-1',
      filePath: 'C:/tmp/vc_stinger_inspect/test_3d_v2.jpg',
      inspect: true,
    })
    expect(img.src).toBe('klaus-media://remote/recovered-tok/file')
    viewer.dispose()
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
})
