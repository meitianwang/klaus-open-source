import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import {
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_FILE_CHARS,
  MAX_TOTAL_INSTRUCTION_CHARS,
  type InstructionSnapshot,
} from './instructions-model'

let React: any
let act: any
let createRoot: any
let InstructionsSettingsTab: any
let happyWindow: any
const originalGlobals = new Map<string, PropertyDescriptor | undefined>()

function makeSnapshot(overrides: Partial<InstructionSnapshot> = {}): InstructionSnapshot {
  return {
    scope: 'global',
    fileName: 'AGENTS.md',
    path: '/Users/example/.klaus-dev-preview/AGENTS.md',
    exists: false,
    content: '',
    revision: null,
    mtimeMs: null,
    chars: 0,
    bytes: 0,
    fallback: null,
    otherEntries: [],
    limits: {
      maxFileChars: MAX_INSTRUCTION_FILE_CHARS,
      maxTotalChars: MAX_TOTAL_INSTRUCTION_CHARS,
      maxFileBytes: MAX_INSTRUCTION_FILE_BYTES,
    },
    ...overrides,
  }
}

async function mount(props: Record<string, unknown> = {}) {
  const container = happyWindow.document.createElement('div')
  happyWindow.document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(InstructionsSettingsTab, props))
  })
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  return { container, root }
}

function setTextareaValue(textarea: HTMLTextAreaElement, nextValue: string) {
  const prototype = Object.getPrototypeOf(textarea)
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')
    ?? Object.getOwnPropertyDescriptor(happyWindow.HTMLTextAreaElement.prototype, 'value')
  descriptor?.set?.call(textarea, nextValue)
  const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'))
  const reactProps = propsKey ? (textarea as any)[propsKey] : null
  if (typeof reactProps?.onChange === 'function') {
    reactProps.onChange({ target: textarea, currentTarget: textarea })
  } else {
    textarea.dispatchEvent(new happyWindow.Event('input', { bubbles: true }))
    textarea.dispatchEvent(new happyWindow.Event('change', { bubbles: true }))
  }
}

beforeAll(async () => {
  for (const key of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLTextAreaElement',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'CustomEvent',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  happyWindow = new Window({ url: 'http://localhost/' })
  happyWindow.currentLang = 'zh'
  const host = globalThis as any
  host.window = happyWindow
  host.document = happyWindow.document
  host.navigator = happyWindow.navigator
  host.HTMLElement = happyWindow.HTMLElement
  host.HTMLTextAreaElement = happyWindow.HTMLTextAreaElement
  host.Node = happyWindow.Node
  host.Event = happyWindow.Event
  host.MouseEvent = happyWindow.MouseEvent
  host.KeyboardEvent = happyWindow.KeyboardEvent
  host.CustomEvent = happyWindow.CustomEvent
  host.MutationObserver = happyWindow.MutationObserver
  host.getComputedStyle = happyWindow.getComputedStyle.bind(happyWindow)
  host.requestAnimationFrame = (callback: any) => setTimeout(() => callback(Date.now()), 0)
  host.cancelAnimationFrame = (id: any) => clearTimeout(id)
  host.IS_REACT_ACT_ENVIRONMENT = true
  React = await import('react')
  act = React.act
  createRoot = (await import('react-dom/client')).createRoot
  InstructionsSettingsTab = (await import('./instructions-tab')).InstructionsSettingsTab
})

afterEach(() => {
  happyWindow.document.body.innerHTML = ''
  happyWindow.currentLang = 'zh'
})

afterAll(async () => {
  await happyWindow.happyDOM.cancelAsync()
  happyWindow.close?.()
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete (globalThis as any)[key]
  }
})

describe('InstructionsSettingsTab streamlined UI', () => {
  test('omits file path, copy-path button, blue empty hint, visible editor label, @import footnote, and budget card while preserving aria-label', async () => {
    const snapshot = makeSnapshot({ exists: false, content: '' })
    happyWindow.settingsApi = {
      instructions: {
        get: async () => ({ ok: true, ...snapshot }),
      },
    }
    happyWindow.klaus = {
      projects: { list: async () => ({ roots: ['/Users/example/workspace/app'], labels: {} }) },
      workspaces: { list: async () => ({ workspaces: [] }) },
    }

    const { container, root } = await mount()
    const text = container.textContent ?? ''

    // Removed clutter must never render in either global or project mode.
    expect(text).not.toContain(snapshot.path)
    expect(text).not.toContain('文件路径')
    expect(text).not.toContain('复制路径')
    expect(text).not.toContain('当前 AGENTS.md 还不存在')
    expect(text).not.toContain('规矩正文（Markdown）')
    expect(text).not.toContain('@import')
    expect(text).not.toContain('生效预算（只读）')
    expect(text).not.toContain('40,000')
    expect(text).not.toContain('64,000')
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
    expect(container.querySelector('label[for="instructions-editor-input"]')).toBeNull()

    // Essential controls and accessible textarea label remain intact.
    const textarea = container.querySelector('#instructions-editor-input') as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    expect(textarea?.getAttribute('aria-label')).toBe('规矩正文（Markdown）')
    expect(text).toContain('尚未创建')
    expect(text).toContain('从磁盘刷新')
    expect(text).toContain('放弃修改')
    expect(text).toContain('创建并保存')

    await act(async () => { root.unmount() })
  })

  test('supports create & save, reload from disk, and discard changes cleanly', async () => {
    let diskSnapshot = makeSnapshot({ exists: false, content: '', revision: null })
    const setPayloads: Array<Record<string, unknown>> = []
    let getCount = 0

    happyWindow.settingsApi = {
      instructions: {
        get: async () => {
          getCount += 1
          return { ok: true, ...diskSnapshot }
        },
        set: async (payload: Record<string, unknown>) => {
          setPayloads.push(payload)
          diskSnapshot = makeSnapshot({
            exists: true,
            content: String(payload.content ?? ''),
            revision: 'rev-1',
            chars: String(payload.content ?? '').length,
            bytes: Buffer.byteLength(String(payload.content ?? ''), 'utf8'),
          })
          return { ok: true, ...diskSnapshot }
        },
      },
    }
    happyWindow.klaus = {
      projects: { list: async () => ({ roots: [], labels: {} }) },
      workspaces: { list: async () => ({ workspaces: [] }) },
    }

    const { container, root } = await mount()
    const textarea = container.querySelector('#instructions-editor-input') as HTMLTextAreaElement
    const findBtn = (label: string) =>
      Array.from<HTMLButtonElement>(container.querySelectorAll('button')).find(btn => (btn.textContent ?? '').trim() === label)

    // Type draft -> Discard restores initial empty draft.
    await act(async () => { setTextareaValue(textarea, 'Temporary draft') })
    expect(textarea.value).toBe('Temporary draft')
    expect(container.textContent).toContain('有未保存修改')
    await act(async () => { findBtn('放弃修改')?.click() })
    expect(textarea.value).toBe('')
    expect(container.textContent).toContain('尚未创建')

    // Type draft -> Create & Save persists and flips button to Save.
    await act(async () => { setTextareaValue(textarea, '# Team rules\n- Keep diffs focused.') })
    await act(async () => { findBtn('创建并保存')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(setPayloads).toEqual([
      { scope: 'global', content: '# Team rules\n- Keep diffs focused.', expectedRevision: null },
    ])
    expect(findBtn('保存')).toBeDefined()

    // External disk update -> Reload from disk fetches latest content.
    diskSnapshot = makeSnapshot({ exists: true, content: '# Updated on disk', revision: 'rev-2' })
    const beforeReloadCalls = getCount
    await act(async () => { findBtn('从磁盘刷新')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(getCount).toBe(beforeReloadCalls + 1)
    expect((container.querySelector('#instructions-editor-input') as HTMLTextAreaElement).value).toBe('# Updated on disk')

    await act(async () => { root.unmount() })
  })

  test('preserves oversized 1 MB guard and backend save error alerts without silent truncation', async () => {
    const snapshot = makeSnapshot({ exists: true, content: 'initial', revision: 'rev-1' })
    let backendReply: Record<string, unknown> = {
      ok: false,
      code: 'TOO_LARGE',
      error: 'Content exceeds the 1048576 byte limit.',
    }
    happyWindow.settingsApi = {
      instructions: {
        get: async () => ({ ok: true, ...snapshot }),
        set: async () => backendReply,
      },
    }
    happyWindow.klaus = {
      projects: { list: async () => ({ roots: [], labels: {} }) },
      workspaces: { list: async () => ({ workspaces: [] }) },
    }

    const { container, root } = await mount()
    const textarea = container.querySelector('#instructions-editor-input') as HTMLTextAreaElement
    const findBtn = (label: string) =>
      Array.from<HTMLButtonElement>(container.querySelectorAll('button')).find(btn => (btn.textContent ?? '').trim() === label)

    // 1) Backend TOO_LARGE failure surfaces the localized 1 MB limit alert and keeps draft untouched.
    await act(async () => { setTextareaValue(textarea, 'updated rules') })
    await act(async () => { findBtn('保存')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 MB')
    expect(textarea.value).toBe('updated rules')

    // 2) Generic backend I/O failure surfaces localized save-failed alert and preserves draft.
    backendReply = { ok: false, code: 'IO_ERROR', error: 'EACCES: permission denied' }
    await act(async () => { setTextareaValue(textarea, 'second draft') })
    await act(async () => { findBtn('保存')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('保存指令文件失败，你的草稿已保留。')
    expect(textarea.value).toBe('second draft')

    // 3) Draft exceeding 1 MB UTF-8 save cap immediately surfaces oversized alert and blocks save.
    await act(async () => { setTextareaValue(textarea, '你'.repeat(360_000)) })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('1 MB')
    expect(findBtn('保存')?.disabled).toBe(true)

    await act(async () => { root.unmount() })
  })

  test('requires explicit confirmation before clearing or heavily shrinking global AGENTS.md while keeping routine and project edits frictionless', async () => {
    const initialGlobal = '# Global instructions\n' + '- Rule line with details.\n'.repeat(8)
    let diskSnapshot = makeSnapshot({
      scope: 'global',
      exists: true,
      content: initialGlobal,
      revision: 'rev-global-1',
      chars: initialGlobal.trim().length,
      bytes: Buffer.byteLength(initialGlobal, 'utf8'),
    })
    const setPayloads: Array<Record<string, unknown>> = []
    let forceConflict = false

    happyWindow.settingsApi = {
      instructions: {
        get: async (params: Record<string, unknown>) => {
          if (params.scope === 'project') {
            return {
              ok: true,
              ...makeSnapshot({
                scope: 'project',
                projectRoot: String(params.projectRoot ?? '/Users/example/workspace/app'),
                exists: true,
                content: '# Project rules\n' + '- Project guideline.\n'.repeat(10),
                revision: 'rev-project-1',
              }),
            }
          }
          return { ok: true, ...diskSnapshot }
        },
        set: async (payload: Record<string, unknown>) => {
          setPayloads.push(payload)
          if (forceConflict) {
            return { ok: false, code: 'CONFLICT', error: 'The instruction file changed externally since it was loaded.' }
          }
          const nextContent = String(payload.content ?? '')
          if (payload.scope === 'project') {
            return {
              ok: true,
              ...makeSnapshot({
                scope: 'project',
                projectRoot: String(payload.projectRoot ?? ''),
                exists: true,
                content: nextContent,
                revision: 'rev-project-2',
              }),
            }
          }
          diskSnapshot = makeSnapshot({
            scope: 'global',
            exists: true,
            content: nextContent,
            revision: 'rev-global-2',
            chars: nextContent.trim().length,
            bytes: Buffer.byteLength(nextContent, 'utf8'),
          })
          return { ok: true, ...diskSnapshot }
        },
      },
    }
    happyWindow.klaus = {
      projects: { list: async () => ({ roots: ['/Users/example/workspace/app'], labels: { '/Users/example/workspace/app': 'app' } }) },
      workspaces: { list: async () => ({ workspaces: [] }) },
    }

    const { container, root } = await mount()
    const getTextarea = () => container.querySelector('#instructions-editor-input') as HTMLTextAreaElement
    const findBtn = (label: string) =>
      Array.from<HTMLButtonElement>(container.querySelectorAll('button')).find(btn => (btn.textContent ?? '').trim() === label)

    // 1) Minor edit saves directly without confirmation.
    const minorEdit = initialGlobal + '\n- Extra note.'
    await act(async () => { setTextareaValue(getTextarea(), minorEdit) })
    await act(async () => { findBtn('保存')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelector('[data-instructions-shrink-confirm]')).toBeNull()
    expect(setPayloads).toHaveLength(1)
    expect(setPayloads[0]).toEqual({
      scope: 'global',
      content: minorEdit,
      expectedRevision: 'rev-global-1',
    })

    // 2) Large shrink (>60%) triggered via Cmd+S opens confirmation without calling set; Cancel keeps draft in editor.
    await act(async () => { setTextareaValue(getTextarea(), '# Short') })
    await act(async () => {
      const textarea = getTextarea()
      const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'))
      const reactProps = propsKey ? (textarea as any)[propsKey] : null
      reactProps?.onKeyDown?.({
        key: 's',
        metaKey: true,
        ctrlKey: false,
        preventDefault: () => {},
      })
    })
    expect(setPayloads).toHaveLength(1)
    const shrinkBanner = container.querySelector('[data-instructions-shrink-confirm="shrink"]')
    expect(shrinkBanner).not.toBeNull()
    expect(shrinkBanner?.textContent).toContain('确认大幅删减全局规矩？')
    await act(async () => { findBtn('取消')?.click() })
    expect(container.querySelector('[data-instructions-shrink-confirm]')).toBeNull()
    expect(getTextarea().value).toBe('# Short')
    expect(setPayloads).toHaveLength(1)

    // 3) English locale clear confirmation + backend revision conflict check on confirm.
    await act(async () => { root.unmount() })
    happyWindow.currentLang = 'en'
    const enMount = await mount()
    const enContainer = enMount.container
    const getEnTextarea = () => enContainer.querySelector('#instructions-editor-input') as HTMLTextAreaElement
    const findEnBtn = (label: string) =>
      Array.from<HTMLButtonElement>(enContainer.querySelectorAll('button')).find(btn => (btn.textContent ?? '').trim() === label)

    await act(async () => { setTextareaValue(getEnTextarea(), '   ') })
    await act(async () => { findEnBtn('Save')?.click() })
    expect(setPayloads).toHaveLength(1)
    const clearBanner = enContainer.querySelector('[data-instructions-shrink-confirm="clear"]')
    expect(clearBanner).not.toBeNull()
    expect(clearBanner?.textContent).toContain('Clear global instructions?')

    // Confirming while disk changed preserves backend CONFLICT protection and draft.
    forceConflict = true
    await act(async () => { findEnBtn('Save anyway')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(setPayloads).toHaveLength(2)
    expect(setPayloads[1]).toEqual({
      scope: 'global',
      content: '   ',
      expectedRevision: 'rev-global-2',
    })
    expect(enContainer.textContent).toContain('File changed on disk')
    expect(getEnTextarea().value).toBe('   ')

    // Reload, clear again, and confirm when clean -> persists cleanly.
    forceConflict = false
    await act(async () => { findEnBtn('Load disk version')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { setTextareaValue(getEnTextarea(), '') })
    await act(async () => { findEnBtn('Save')?.click() })
    expect(enContainer.querySelector('[data-instructions-shrink-confirm="clear"]')).not.toBeNull()
    await act(async () => { findEnBtn('Save anyway')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(setPayloads).toHaveLength(3)
    expect(setPayloads[2]).toEqual({
      scope: 'global',
      content: '',
      expectedRevision: 'rev-global-2',
    })

    // 4) Switching to project scope allows clearing project AGENTS.md without global shrink prompt.
    await act(async () => { findEnBtn('Projects')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { setTextareaValue(getEnTextarea(), '') })
    await act(async () => { findEnBtn('Save')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(enContainer.querySelector('[data-instructions-shrink-confirm]')).toBeNull()
    expect(setPayloads).toHaveLength(4)
    expect(setPayloads[3]).toEqual({
      scope: 'project',
      projectRoot: '/Users/example/workspace/app',
      content: '',
      expectedRevision: 'rev-project-1',
    })

    await act(async () => { enMount.root.unmount() })
  })
})
