import { parseDeviceIdentity } from './remote-identity'

type Invoke = (channel: string, ...args: unknown[]) => Promise<any>

/** Native child views belong to this window, independently of chat execution. */
export function browserPresentationApi(invokeLocal: Invoke) {
  return {
    hide: () => invokeLocal('browser-use:hide'),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) => invokeLocal('browser-use:set-bounds', { bounds }),
    async setConversation(conversationId: string) {
      if (parseDeviceIdentity(conversationId)) {
        await invokeLocal('browser-use:set-conversation', { conversationId: 'manual' })
        await invokeLocal('browser-use:hide')
        return { ok: true, unavailable: true }
      }
      return invokeLocal('browser-use:set-conversation', { conversationId })
    },
  }
}
