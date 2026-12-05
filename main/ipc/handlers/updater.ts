import type { Json } from '../contract';
import { ChannelRegistry } from '../registry';
import { object } from '../../services/service-types';
import type { PendingUpdateInstallConfirmations } from '../../updater/confirm-requests';
import type { UpdateService } from '../../updater/service';

export const UPDATER_CHANNELS = [
  'updater:status',
  'updater:check',
  'updater:install',
  'updater:answer-install-confirm',
] as const;
export function registerUpdaterHandlers(
  registry: ChannelRegistry,
  service: UpdateService,
  confirmations?: PendingUpdateInstallConfirmations,
): void {
  registry.register('updater:status', () => service.snapshot() as unknown as Json, 'updater');
  // A person asking for a check is the only attempt allowed to produce a visible
  // result notice; the background cadence calls the service without the flag.
  registry.register('updater:check', async context => {
    const args = object(context.args[0]);
    return await service.check({
      explicit: args.explicit === true,
      download: args.download === true,
    }) as unknown as Json;
  }, 'updater');
  registry.register('updater:install', async () => await service.install() as unknown as Json, 'updater');
  registry.register('updater:answer-install-confirm', context => {
    const args = object(context.args[0]);
    const requestId = typeof args.requestId === 'string' ? args.requestId.trim() : '';
    const settled = requestId && confirmations ? confirmations.answer(requestId, args.confirmed === true) : false;
    return { ok: true, settled } as unknown as Json;
  }, 'updater');
}