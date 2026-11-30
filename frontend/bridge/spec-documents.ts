import { parseDeviceIdentity } from './remote-identity'

interface Dependencies {
  currentSessionId(): string | null
  invoke(channel: string, payload: Record<string, unknown>): Promise<any>
  capabilities(hostId: string): Promise<any>
  exportLocal(name: string, content: string): Promise<any>
  present(document: { sessionId: string; path: string; content: string; revision: string }): void
  unavailable(): string
  epoch(): number
}

/** Document data crosses the device link; presentation stays in this window. */
export function specDocumentApi(deps: Dependencies) {
  const capabilities = new Map<string, { epoch: number; value: Promise<any> }>()
  const scope = (sessionId?: string | null) => sessionId ?? deps.currentSessionId()
  async function supported(sessionId: string | null, field: 'scopedRead' | 'scopedWrite') {
    const remote = parseDeviceIdentity(sessionId)
    if (!remote) return
    const epoch = deps.epoch()
    let saved = capabilities.get(remote.hostId)
    if (!saved || saved.epoch !== epoch) {
      saved = { epoch, value: deps.capabilities(remote.hostId) }
      capabilities.set(remote.hostId, saved)
    }
    try { if ((await saved.value)?.[field] !== true) throw new Error(deps.unavailable()) }
    catch (error) {
      capabilities.delete(remote.hostId)
      const message = error instanceof Error ? error.message : String(error)
      if (/unsupported|not allowed|forbidden|unknown.*channel|method.*not.*found|invalid.*channel/i.test(message)) throw new Error(deps.unavailable())
      throw error
    }
  }
  async function ensureReview(sessionId: string) {
    await supported(sessionId, 'scopedRead')
    await supported(sessionId, 'scopedWrite')
  }
  return {
    ensureReview,
    async setMode(sessionId: string, enabled: boolean) {
      if (enabled) await ensureReview(sessionId)
      return deps.invoke('session:set-spec-mode', { sessionId, enabled })
    },
    async read(path: string, owner?: string | null) {
      const sessionId = scope(owner)
      await supported(sessionId, 'scopedRead')
      return deps.invoke('spec:read-doc', { path, ...(sessionId ? { sessionId } : {}) })
    },
    async open(path: string, owner?: string | null) {
      const sessionId = scope(owner)
      await supported(sessionId, 'scopedRead')
      const result = await deps.invoke('spec:open-doc', { path, ...(sessionId ? { sessionId } : {}) })
      if (parseDeviceIdentity(sessionId) && result?.ok === true && typeof result.content === 'string') {
        deps.present({ sessionId: sessionId!, path, content: result.content, revision: result.revision })
      }
      return result
    },
    async write(sessionId: string, path: string, content: string, revision: string) {
      await supported(sessionId, 'scopedWrite')
      return deps.invoke('spec:save-doc', { sessionId, path, content, revision })
    },
    export: (name: string, content: string) => deps.exportLocal(name, content),
  }
}
