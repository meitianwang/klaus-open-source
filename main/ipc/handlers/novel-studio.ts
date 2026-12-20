import type { Json } from '../contract';
import type { ChannelRegistry, HandlerContext } from '../registry';

/** Validates workspace ownership, window attribution, and isolated runtime payloads for Novel Studio. */
export function registerNovelStudioHandlers(registry: ChannelRegistry, deps: {
  service: { invoke(context: HandlerContext): Promise<Json> | Json };
}): void {
  for (const channel of [
    'novel-studio:list',
    'novel-studio:open',
    'novel-studio:open-result',
    'novel-studio:panel-show',
    'novel-studio:panel-set-bounds',
    'novel-studio:panel-hide',
    'novel-studio:panel-close',
    'novel-studio:runtime-action',
  ]) {
    registry.register(channel, async context => {
      try {
        return await deps.service.invoke(context);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }, 'novel-studio');
  }
}
