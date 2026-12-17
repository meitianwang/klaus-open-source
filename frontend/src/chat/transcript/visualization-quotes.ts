// Only mounted, writable transcripts register a destination. No composer
// capability or session identifier crosses into the sandbox.
export const MAX_QUOTE_CHARS = 4096
const QUOTE_LIFETIME_MS = 30_000

interface Destination {
  sessionId: string
  current: () => string | undefined
  add: (text: string) => void
  clear?: () => void
}

const destinations = new WeakMap<HTMLElement, Destination>()

export function registerVisualizationQuotes(container: HTMLElement, sessionId: string, current: Destination['current'], add: Destination['add']) {
  const destination: Destination = { sessionId, current, add }
  destinations.set(container, destination)
  return () => {
    destination.clear?.()
    destinations.delete(container)
  }
}

function destinationFor(frame: HTMLIFrameElement) {
  for (let node = frame.parentElement; node; node = node.parentElement) {
    const destination = destinations.get(node)
    if (destination) return destination
  }
  return undefined
}

export function connectVisualizationQuotes(frame: HTMLIFrameElement, toolbar: HTMLElement, sessionId: string, port: MessagePort, label: () => string) {
  const source = frame.contentWindow
  const ownerDocument = frame.ownerDocument
  let owner: Destination | undefined
  let button: HTMLButtonElement | undefined
  let timer: number | undefined
  const clear = () => {
    if (owner?.clear === clear) delete owner.clear
    owner = undefined
    button?.remove()
    button = undefined
    window.clearTimeout(timer)
  }
  const current = () => {
    if (!frame.isConnected || frame.contentWindow !== source || ownerDocument.activeElement !== frame) return
    const destination = destinationFor(frame)
    if (destination?.sessionId === sessionId && destination.current() === sessionId) return destination
  }
  port.onmessage = ({ data }) => {
    clear()
    const destination = current()
    if (!destination || typeof data !== 'string' || !data.trim() || data.length > MAX_QUOTE_CHARS) return
    destination.clear?.()
    owner = destination
    destination.clear = clear
    const expiresAt = performance.now() + QUOTE_LIFETIME_MS
    const candidate = ownerDocument.createElement('button')
    candidate.type = 'button'
    candidate.className = 'klaus-inline-vis-tool klaus-inline-vis-quote'
    candidate.textContent = label()
    candidate.onmousedown = event => event.preventDefault()
    candidate.onclick = event => {
      if (!event.isTrusted || button !== candidate || current() !== destination) return
      clear()
      if (performance.now() < expiresAt) destination.add(data)
    }
    button = candidate
    toolbar.prepend(candidate)
    timer = window.setTimeout(clear, QUOTE_LIFETIME_MS)
  }
  return () => {
    clear()
    port.close()
  }
}
