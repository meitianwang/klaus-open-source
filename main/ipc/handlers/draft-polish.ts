import type { Json } from '../contract';
import { payload } from '../arguments';
import type { ChannelRegistry } from '../registry';
import type { DraftPolishService } from '../../services/draft-polish';

export const DRAFT_POLISH_CHANNELS = [
  'composer:polish',
  'composer:polish:cancel',
] as const;

export function registerDraftPolishHandlers(registry: ChannelRegistry, service: DraftPolishService): void {
  registry.register('composer:polish', async context => {
    const value = payload(context);
    const tokens = Array.isArray(value.tokens)
      ? value.tokens.flatMap(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, Json>;
          return typeof row.placeholder === 'string' && typeof row.label === 'string'
            ? [{ placeholder: row.placeholder, label: row.label }]
            : [];
        })
      : undefined;
    const attachments = Array.isArray(value.attachments)
      ? value.attachments.filter((item): item is string => typeof item === 'string')
      : undefined;
    const result = await service.polish(context.senderId, {
      sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
      text: typeof value.text === 'string' ? value.text : '',
      tokens,
      attachments,
      operationId: typeof value.operationId === 'string' ? value.operationId : undefined,
    });
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'draft-polish');

  registry.register('composer:polish:cancel', context => {
    const value = payload(context);
    const operationId = typeof value.operationId === 'string' ? value.operationId : undefined;
    const cancelled = service.cancel(context.senderId, operationId);
    return { ok: true, cancelled } as unknown as Json;
  }, 'draft-polish');
}
