import type { ChannelRegistry } from '../registry';
import type { UsageService } from '../../services/usage';
import { object, string } from '../../services/service-types';

export function registerUsageHandlers(registry: ChannelRegistry, service: UsageService): void {
  registry.register('usage:subscriptions', ctx => {
    const arg = object(ctx.args[0]);
    const sessionId = string(arg.sessionId) || undefined;
    const force = arg.force === true;
    // Headless remote and mobile callers must not open interactive renewal tabs on this machine.
    const allowRenewal = ctx.role !== 'mobile';
    return force || !allowRenewal
      ? service.query(sessionId, { ...(force ? { force: true } : {}), ...(!allowRenewal ? { allowRenewal: false } : {}) })
      : service.query(sessionId);
  }, 'usage');
}
