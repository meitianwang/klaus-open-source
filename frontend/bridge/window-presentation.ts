import { parseDeviceIdentity } from './remote-identity'

type Invoke = (channel: string, ...args: unknown[]) => Promise<any>

export const WINDOW_LOCAL_NATIVE_PANEL_PREFIXES = [
  'canvas',
  'prototype',
  'video-editing',
  'ppt',
  'design',
  'photo-editing',
  'motion-graphics',
  'equity-research',
  'novel-studio',
] as const

/** Presentation and open-ack channels always target this local window's native child views. */
export const WINDOW_LOCAL_NATIVE_PANEL_CHANNELS = WINDOW_LOCAL_NATIVE_PANEL_PREFIXES.flatMap(prefix => [
  `${prefix}:panel-hide`,
  `${prefix}:panel-close`,
  `${prefix}:panel-set-bounds`,
  `${prefix}:open-result`,
])

/** Native child views belong to this window, independently of chat execution. */
export function browserPresentationApi(invokeLocal: Invoke) {
  return {
    hide: () => invokeLocal('browser-use:hide'),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) => invokeLocal('browser-use:set-bounds', { bounds }),
    async setConversation(conversationId: string) {
      if (parseDeviceIdentity(conversationId)) {
        // Queue both before yielding so a late reply cannot hide a newer local tab.
        await Promise.all([
          invokeLocal('browser-use:set-conversation', { conversationId: 'manual' }),
          invokeLocal('browser-use:hide'),
        ])
        return { ok: true, unavailable: true }
      }
      return invokeLocal('browser-use:set-conversation', { conversationId })
    },
  }
}
