import { describe, expect, test } from 'bun:test'
import {
  canAcceptWindowFileDrop,
  classifyWindowDragOver,
  extractLocalFilePath,
  findActiveBotGroupHost,
  findSideComposerTarget,
  hideGlobalDropOverlay,
  isDropLeavingWindow,
} from './file-drop'

function fakeElement(opts: {
  id?: string
  classes?: string[]
  hidden?: boolean
  display?: string
  visibility?: string
  matches?: Record<string, any>
  queries?: Record<string, any>
} = {}): any {
  const classSet = new Set(opts.classes || [])
  const el: any = {
    id: opts.id || '',
    hidden: Boolean(opts.hidden),
    classList: {
      contains: (name: string) => classSet.has(name),
      add: (name: string) => { classSet.add(name) },
      remove: (name: string) => { classSet.delete(name) },
    },
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({
          display: opts.display ?? 'flex',
          visibility: opts.visibility ?? 'visible',
        }),
      },
    },
    closest: (selector: string) => {
      if (!opts.matches) return null
      for (const [key, val] of Object.entries(opts.matches)) {
        if (selector === key || selector.split(',').map(s => s.trim()).includes(key)) return val
      }
      return null
    },
    querySelector: (selector: string) => opts.queries?.[selector] ?? null,
  }
  return el
}

describe('file-drop helpers', () => {
  test('findActiveBotGroupHost ignores inactive #bot-group-room-host that lacks hidden attr', () => {
    const inactiveHost = fakeElement({ id: 'bot-group-room-host', classes: ['bot-group-room-host'], display: 'none' })
    const doc = {
      querySelector: (sel: string) => sel.includes('.active') ? null : inactiveHost,
    }
    expect(findActiveBotGroupHost(doc, null)).toBeNull()
    expect(findActiveBotGroupHost(doc, undefined)).toBeNull()
  })

  test('findActiveBotGroupHost returns host only when .active and rendered', () => {
    const activeHost = fakeElement({ id: 'bot-group-room-host', classes: ['bot-group-room-host', 'active'], display: 'flex' })
    const hiddenActiveHost = fakeElement({ id: 'bot-group-room-host', classes: ['bot-group-room-host', 'active'], display: 'none' })
    expect(findActiveBotGroupHost({ querySelector: () => activeHost }, 'grp-1')).toBe(activeHost)
    expect(findActiveBotGroupHost({ querySelector: () => activeHost }, null)).toBeNull()
    expect(findActiveBotGroupHost({ querySelector: () => hiddenActiveHost }, 'grp-1')).toBeNull()
  })

  test('findSideComposerTarget resolves right, left, and panel-body drops', () => {
    const rightWrapper = fakeElement({ id: 'side-input-wrapper' })
    const leftWrapper = fakeElement({ id: 'left-side-input-wrapper' })
    const leftPanel = fakeElement({
      id: 'left-side-chat-panel',
      queries: { '#side-input-wrapper, #left-side-input-wrapper': leftWrapper },
    })
    const hiddenPanel = fakeElement({
      id: 'left-side-chat-panel',
      hidden: true,
      queries: { '#side-input-wrapper, #left-side-input-wrapper': leftWrapper },
    })

    expect(findSideComposerTarget(fakeElement({ matches: { '#side-input-wrapper': rightWrapper } }))).toBe(rightWrapper)
    expect(findSideComposerTarget(fakeElement({ matches: { '#left-side-input-wrapper': leftWrapper } }))).toBe(leftWrapper)
    expect(findSideComposerTarget(fakeElement({ matches: { '#left-side-chat-panel': leftPanel } }))).toBe(leftWrapper)
    expect(findSideComposerTarget(fakeElement({ matches: { '#left-side-chat-panel': hiddenPanel } }))).toBeNull()
  })

  test('canAcceptWindowFileDrop allows all chat surfaces and blocks non-chat views and modals', () => {
    const cleanDoc = {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [] as any,
    }
    // Normal / Project / Bot 1v1 / Friends conversations share the main chat stage (currentNonChatView === null)
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: null, activeBotGroupRoomId: null })).toBe(true)

    // Non-chat full views (Settings, Friends directory, Skills, Plugins, Diff, Workspace) must not light up chat drop overlay
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: 'friends', activeBotGroupRoomId: null })).toBe(false)
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: 'skills', activeBotGroupRoomId: null })).toBe(false)
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: null, workspaceMainActive: true })).toBe(false)
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: null, diffViewActive: true })).toBe(false)

    const settingsActive = fakeElement({ id: 'settings-view', classes: ['active'] })
    expect(canAcceptWindowFileDrop({
      doc: { ...cleanDoc, getElementById: (id: string) => id === 'settings-view' ? settingsActive : null },
      currentNonChatView: null,
    })).toBe(false)

    // Blocking modal prevents chat drop overlay
    const modal = fakeElement({ display: 'flex' })
    expect(canAcceptWindowFileDrop({
      doc: { ...cleanDoc, querySelectorAll: () => [modal] as any },
      currentNonChatView: null,
    })).toBe(false)

    // Local modal/picker dropzones own their own drag handling
    const projectDropTarget = fakeElement({ matches: { '#project-modal-dropzone': fakeElement() } })
    expect(canAcceptWindowFileDrop({ doc: cleanDoc, currentNonChatView: null, target: projectDropTarget })).toBe(false)

    // Active Bot group room accepts window drops
    const activeGroupHost = fakeElement({ id: 'bot-group-room-host', classes: ['active'], display: 'flex' })
    expect(canAcceptWindowFileDrop({
      doc: { ...cleanDoc, querySelector: () => activeGroupHost },
      currentNonChatView: null,
      activeBotGroupRoomId: 'grp-1',
    })).toBe(true)

    // Visible side chat panel accepts drops even while a non-chat view is open
    const sideWrapper = fakeElement({ id: 'side-input-wrapper' })
    const sideTarget = fakeElement({ matches: { '#side-input-wrapper': sideWrapper } })
    expect(canAcceptWindowFileDrop({
      doc: cleanDoc,
      currentNonChatView: 'skills',
      target: sideTarget,
    })).toBe(true)
  })

  test('classifyWindowDragOver handles Files, image/*, browser text/html, and recovers stale internal drags', () => {
    expect(classifyWindowDragOver(['Files'], true)).toEqual({ accept: true, showOverlay: true, clearInternalDrag: true })
    expect(classifyWindowDragOver(['image/png'], true)).toEqual({ accept: true, showOverlay: true, clearInternalDrag: true })
    expect(classifyWindowDragOver(['text/uri-list'], false)).toEqual({ accept: true, showOverlay: true, clearInternalDrag: false })
    expect(classifyWindowDragOver(['text/uri-list'], true)).toEqual({ accept: false, showOverlay: false, clearInternalDrag: false })
    expect(classifyWindowDragOver(['text/html'], false)).toEqual({ accept: true, showOverlay: false, clearInternalDrag: false })

    // Plain-text + HTML selection drag into an editable input keeps native editing
    const editableTarget = fakeElement({ matches: { textarea: fakeElement() } })
    expect(classifyWindowDragOver(['text/html', 'text/plain'], false, editableTarget)).toEqual({
      accept: false,
      showOverlay: false,
      clearInternalDrag: false,
    })
  })

  test('isDropLeavingWindow prevents flicker when crossing into an embedded iframe', () => {
    const win = { innerWidth: 1200, innerHeight: 800 }
    // Crossing into an iframe yields relatedTarget === null while pointer is well inside viewport
    expect(isDropLeavingWindow({ relatedTarget: null, clientX: 600, clientY: 400 }, win)).toBe(false)
    // Exiting viewport edges clears overlay
    expect(isDropLeavingWindow({ relatedTarget: null, clientX: 0, clientY: 400 }, win)).toBe(true)
    expect(isDropLeavingWindow({ relatedTarget: null, clientX: 1200, clientY: 400 }, win)).toBe(true)
    expect(isDropLeavingWindow({ relatedTarget: null, clientX: 500, clientY: -2 }, win)).toBe(true)
    // Moving between regular DOM children never counts as leaving
    expect(isDropLeavingWindow({ relatedTarget: {} as EventTarget, clientX: 0, clientY: 0 }, win)).toBe(false)
  })

  test('extractLocalFilePath prefers Electron bridge over deprecated File.path', () => {
    const file = { name: 'repo', path: '/legacy/path' } as unknown as File
    expect(extractLocalFilePath(file, () => '/bridged/path')).toBe('/bridged/path')
    expect(extractLocalFilePath(file, () => '')).toBe('/legacy/path')
    expect(extractLocalFilePath(file, () => '/bad\0path')).toBe('/legacy/path')
    expect(extractLocalFilePath({ name: 'x' } as File, null)).toBe('')
  })

  test('hideGlobalDropOverlay removes active class cleanly', () => {
    const overlay = fakeElement({ id: 'drop-overlay', classes: ['drop-overlay', 'active'] })
    const doc = { getElementById: (id: string) => id === 'drop-overlay' ? overlay : null } as unknown as Document
    hideGlobalDropOverlay(doc)
    expect(overlay.classList.contains('active')).toBe(false)
  })
})
