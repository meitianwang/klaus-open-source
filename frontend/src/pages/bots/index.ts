import { initBotsBridge, mountBotsSurfaces } from './BotsPage'

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      initBotsBridge()
      mountBotsSurfaces()
    })
  } else {
    initBotsBridge()
    mountBotsSurfaces()
  }
}

export { BotInlineDispatchedCard, mountBotsSurfaces, renderBotCreatedThreadListHtml } from './BotsPage'
export * from './store'
export * from './BotAvatar'
