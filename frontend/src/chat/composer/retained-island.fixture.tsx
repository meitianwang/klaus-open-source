import { afterAll, beforeAll, expect, test } from 'bun:test'
import { Window } from 'happy-dom'

let React: typeof import('react')
let act: typeof import('react').act
let createRoot: typeof import('react-dom/client').createRoot
let createPortal: typeof import('react-dom').createPortal
let islands: typeof import('./retained-island')
let queueModule: typeof import('./follow-up-queue')
let modelModule: typeof import('./model-select')
let permissionModule: typeof import('./permission-select')
let happy: any
const originals = new Map<string, PropertyDescriptor | undefined>()
beforeAll(async () => {
  happy = new Window({ url: 'http://localhost/' })
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node', 'Event', 'InputEvent', 'MouseEvent', 'KeyboardEvent', 'CustomEvent', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    ;(globalThis as any)[key] = key === 'window' ? happy : key === 'IS_REACT_ACT_ENVIRONMENT' ? true
      : typeof happy[key] === 'function' && ['getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'].includes(key) ? happy[key].bind(happy) : happy[key]
  }
  happy.currentLang = 'en'
  happy.tt = (key: string) => key
  happy.klaus = { session: { getPermissionMode: async () => ({ mode: 'bypassPermissions' }), setUltraMode: async () => ({ ok: true }), setPermissionMode: async () => ({ ok: true }) } }
  React = await import('react'); act = React.act
  createRoot = (await import('react-dom/client')).createRoot
  createPortal = (await import('react-dom')).createPortal
  islands = await import('./retained-island')
  queueModule = await import('./follow-up-queue')
  modelModule = await import('./model-select')
  permissionModule = await import('./permission-select')
})
afterAll(async () => {
  await happy.happyDOM.cancelAsync()
  happy.close()
  for (const [key, value] of originals) {
    if (value) Object.defineProperty(globalThis, key, value)
    else delete (globalThis as any)[key]
  }
})
function container() { const element = document.createElement('div'); document.body.append(element); return element }
async function click(element: Element | null) {
  expect(element).not.toBeNull()
  await act(async () => { (element as HTMLElement).click() })
}

test('Activity preserves authored DOM state while hidden handlers and transient portals are suspended', async () => {
  let effects = 0
  function Probe() {
    const [count, setCount] = React.useState(0)
    const [open, setOpen] = islands.useRetainedOpenState()
    React.useEffect(() => {
      effects++
      const update = () => setCount(value => value + 1)
      document.addEventListener('probe-input', update)
      return () => { effects--; document.removeEventListener('probe-input', update) }
    }, [])
    return <><input defaultValue="Initial" /><span>{count}</span><button onClick={() => setOpen(true)}>Open</button>{open && createPortal(<section data-transient="true" />, document.body)}</>
  }
  const root = container()
  let api!: ReturnType<typeof islands.mountRetainedIsland>
  await act(async () => { api = islands.mountRetainedIsland(createRoot(root), () => <Probe />) })
  const input = root.querySelector('input')!
  input.value = 'New authored text'; input.setSelectionRange(2, 6)
  await act(async () => { document.dispatchEvent(new Event('probe-input')) })
  await click(root.querySelector('button'))
  expect(document.querySelector('[data-transient]')).not.toBeNull()
  await act(async () => { api.setVisible(false) })
  expect(effects).toBe(0)
  expect(document.querySelector('[data-transient]')).toBeNull()
  document.dispatchEvent(new Event('probe-input'))
  await act(async () => { api.setVisible(true) })
  expect(effects).toBe(1)
  expect(root.querySelector('span')!.textContent).toBe('1')
  expect(root.querySelector('input')).toBe(input)
  expect(input.value).toBe('New authored text')
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6])
  expect(document.querySelector('[data-transient]')).toBeNull()
  await act(async () => { api.dispose() })
  expect(effects).toBe(0)
  expect(root.childNodes.length).toBe(0)
  root.remove()
})

test('the real queue closes its body portal before deferring hidden work and retains its row on return', async () => {
  const root = container()
  let api!: NonNullable<ReturnType<typeof queueModule.mountFollowUpQueue>>
  await act(async () => {
    api = queueModule.mountFollowUpQueue(root, { onResume() {}, onDeliver() {}, onEdit() {}, onDelete() {}, onReorder() {}, onToggleQueueing() {} })!
    api.render([{ id: 'retained-row', preview: 'Retained input', summary: '', summaryOnly: false, paused: false, mutationPending: false, pausedTitle: '', pausedDetail: '', dispatching: false, thumbnail: null }], null, true, 'owner')
  })
  await click(root.querySelector('[data-follow-up-action="more"]'))
  expect(document.querySelector('[data-follow-up-action="edit"]')).not.toBeNull()
  await act(async () => { api.setVisible(false) })
  expect(document.querySelector('[data-follow-up-action="edit"]')).toBeNull()
  await act(async () => { api.setVisible(true) })
  expect(root.textContent).toContain('Retained input')
  expect(document.querySelector('[data-follow-up-action="edit"]')).toBeNull()
  await act(async () => { api.dispose() })
  expect(root.childNodes.length).toBe(0)
  root.remove()
})

test('model and permission confirmations cannot survive hiding or publish an old selection', async () => {
  const modelRoot = container(), permissionRoot = container()
  let writes = 0
  happy.klaus.session.setUltraMode = happy.klaus.session.setPermissionMode = async () => { writes++; return { ok: true } }
  let model!: NonNullable<ReturnType<typeof modelModule.mountModelSelect>>
  let permission!: NonNullable<ReturnType<typeof permissionModule.mountPermissionSelect>>
  await act(async () => {
    model = modelModule.mountModelSelect(modelRoot, { getSessionId: () => 'owner' })!
    model.setItems([{ value: 'custom:test', label: 'Retained model', supportedThinkingLevels: ['low', 'high'] }], { value: 'custom:test' })
    permission = permissionModule.mountPermissionSelect(permissionRoot, () => 'owner')!
    permission.setValue('default')
  })
  await click(modelRoot.querySelector('button[aria-haspopup="menu"]'))
  await click(document.querySelector('.kls-select-panel button[aria-haspopup="menu"]'))
  expect((document.querySelector('[role="menu"]') as HTMLElement | null)?.hidden).toBe(false)
  await act(async () => { model.setVisible(false); model.setVisible(true) })
  expect((document.querySelector('.kls-select-panel') as HTMLElement | null)?.hidden ?? true).toBe(true)
  expect((document.querySelector('[role="menu"]') as HTMLElement | null)?.hidden ?? true).toBe(true)
  expect(modelRoot.textContent).toContain('Retained model')
  await click(permissionRoot.querySelector('button[aria-haspopup="menu"]'))
  await click(document.querySelector('[data-preset="bypassPermissions"]'))
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  await act(async () => { permission.setVisible(false); permission.setVisible(true) })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(writes).toBe(0)
  await act(async () => { model.dispose(); permission.dispose() })
  expect(modelRoot.childNodes.length + permissionRoot.childNodes.length).toBe(0)
  modelRoot.remove(); permissionRoot.remove()
})

test('model trigger exposes a next-request tooltip only while a main turn is running and closed', async () => {
  const mainRoot = container()
  mainRoot.id = 'main-model-select'
  const sidePanel = container()
  sidePanel.setAttribute('data-klaus-tooltips', 'off')
  const sideRoot = document.createElement('div')
  sideRoot.id = 'side-model-select'
  sidePanel.append(sideRoot)

  let mainModel!: NonNullable<ReturnType<typeof modelModule.mountModelSelect>>
  let sideModel!: NonNullable<ReturnType<typeof modelModule.mountModelSelect>>
  await act(async () => {
    mainModel = modelModule.mountModelSelect(mainRoot, { getSessionId: () => 'main-session' })!
    mainModel.setItems([{ value: 'custom:test', label: 'Main model' }], { value: 'custom:test' })
    sideModel = modelModule.mountModelSelect(sideRoot, { getSessionId: () => 'side-session' })!
    sideModel.setItems([{ value: 'custom:test', label: 'Side model' }], { value: 'custom:test' })
  })

  const mainTrigger = () => mainRoot.querySelector('button.kls-select-trigger') as HTMLElement
  const sideTrigger = () => sideRoot.querySelector('button.kls-select-trigger') as HTMLElement
  expect(mainTrigger().getAttribute('data-klaus-tip')).toBeNull()
  expect(mainTrigger().getAttribute('title')).toBeNull()

  const runningState = { running: true, streamMode: 'requesting', currentInference: null, modelUpdate: null }
  await act(async () => {
    mainModel.setRuntime(runningState)
    sideModel.setRuntime(runningState)
  })
  expect(mainTrigger().getAttribute('data-klaus-tip')).toBe('main_model_running_switch_tooltip')
  expect(mainTrigger().getAttribute('data-klaus-tip-placement')).toBe('top')
  expect(sideTrigger().getAttribute('data-klaus-tip')).toBeNull()
  expect(sideTrigger().getAttribute('title')).toBeNull()

  await click(mainTrigger())
  expect(mainTrigger().getAttribute('data-klaus-tip')).toBeNull()
  await click(mainTrigger())
  expect(mainTrigger().getAttribute('data-klaus-tip')).toBe('main_model_running_switch_tooltip')

  await act(async () => {
    mainModel.setRuntime({ ...runningState, running: false, streamMode: 'idle' })
  })
  expect(mainTrigger().getAttribute('data-klaus-tip')).toBeNull()
  expect(mainTrigger().getAttribute('data-klaus-tip-placement')).toBeNull()

  await act(async () => { mainModel.dispose(); sideModel.dispose() })
  mainRoot.remove(); sidePanel.remove()
})

test('long model lists render a search box that filters, handles Escape/Enter, and resets on close', async () => {
  const root = container()
  root.id = 'main-model-select'
  const chosen: string[] = []
  happy.klaus.session.setMainModel = async (mode: string) => { chosen.push(mode); return { ok: true } }

  const makeItems = (count: number) => Array.from({ length: count }, (_, index) => ({
    value: `custom:provider/model-${index}`,
    label: index === 7 ? 'DeepSeek Reasoner' : `Model ${index}`,
  }))

  let model!: NonNullable<ReturnType<typeof modelModule.mountModelSelect>>
  await act(async () => {
    model = modelModule.mountModelSelect(root, { getSessionId: () => 'search-session' })!
    model.setItems(makeItems(modelModule.MODEL_SEARCH_THRESHOLD - 1), { value: 'custom:provider/model-0' })
  })
  await click(root.querySelector('button.kls-select-trigger'))
  expect(document.querySelector('input[data-model-search="true"]')).toBeNull()
  await click(root.querySelector('button.kls-select-trigger'))

  await act(async () => {
    model.setItems(makeItems(modelModule.MODEL_SEARCH_THRESHOLD), { value: 'custom:provider/model-0' })
  })
  await click(root.querySelector('button.kls-select-trigger'))
  const input = document.querySelector('input[data-model-search="true"]') as HTMLInputElement | null
  expect(input).not.toBeNull()
  expect(document.activeElement).toBe(input)

  const setSearch = async (text: string) => {
    await act(async () => {
      input!.focus()
      input!.dispatchEvent(new happy.Event('focusin', { bubbles: true }))
      input!.dispatchEvent(new happy.KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      Object.getOwnPropertyDescriptor(happy.HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input!.dispatchEvent(new happy.InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }))
      input!.dispatchEvent(new happy.Event('change', { bubbles: true }))
      input!.dispatchEvent(new happy.KeyboardEvent('keyup', { key: 'a', bubbles: true }))
    })
  }

  await setSearch('deepseek')
  const matched = [...document.querySelectorAll('button[data-model-value]')]
  expect(matched.map(el => el.getAttribute('data-model-value'))).toEqual(['custom:provider/model-7'])

  await setSearch('no-such-model')
  expect(document.querySelectorAll('button[data-model-value]').length).toBe(0)
  expect(document.querySelector('.kls-select-panel')?.textContent).toContain('no_matching_models')

  // First Escape clears the search query without closing the menu.
  await act(async () => {
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect(input!.value).toBe('')
  expect((document.querySelector('.kls-select-panel') as HTMLElement).hidden).toBe(false)
  expect(document.querySelectorAll('button[data-model-value]').length).toBe(modelModule.MODEL_SEARCH_THRESHOLD)

  // Enter selects the first matching enabled model.
  await setSearch('reasoner')
  await act(async () => {
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(chosen).toEqual(['custom:provider/model-7'])

  // Second Escape (when query is empty) closes the menu and resets state.
  await setSearch('')
  await act(async () => {
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  expect((document.querySelector('.kls-select-panel') as HTMLElement | null)?.hidden ?? true).toBe(true)

  await act(async () => { model.dispose() })
  root.remove()
})
