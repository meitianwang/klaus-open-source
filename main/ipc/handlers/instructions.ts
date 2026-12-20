import type { Json } from '../contract';
import type { ChannelRegistry } from '../registry';
import { InstructionsService, type InstructionsServiceDeps } from '../../services/instructions';
import { object } from '../../services/service-types';

export const INSTRUCTION_CHANNELS = ['settings:instructions:get', 'settings:instructions:set'] as const;

export function registerInstructionsHandlers(
  registry: ChannelRegistry,
  deps: InstructionsServiceDeps & { instructions?: InstructionsService },
): InstructionsService {
  const service = deps.instructions ?? new InstructionsService(deps);
  registry.register('settings:instructions:get', async ctx => (await service.get(object(ctx.args[0]))) as unknown as Json, 'instructions');
  registry.register('settings:instructions:set', async ctx => (await service.set(object(ctx.args[0]))) as unknown as Json, 'instructions');
  return service;
}
