import type { ChannelRegistry } from '../registry';
import type { UsageService } from '../../services/usage';
import { object, string } from '../../services/service-types';

export function registerUsageHandlers(registry: ChannelRegistry, service: UsageService): void {
  registry.register('usage:subscriptions', ctx => {
    const arg = object(ctx.args[0]);
    const sessionId = string(arg.sessionId) || undefined;
    const source = string(arg.source).trim() || undefined;
    const force = arg.force === true;
    // Headless remote/mobile callers and explicit cross-source/single-source
    // inspections are strictly read-only and must never open interactive renewal tabs.
    const allowRenewal = ctx.role !== 'mobile' && source === undefined;
    return force || !allowRenewal || source !== undefined
      ? service.query(sessionId, {
        ...(force ? { force: true } : {}),
        ...(!allowRenewal ? { allowRenewal: false } : {}),
        ...(source !== undefined ? { source } : {}),
      })
      : service.query(sessionId);
  }, 'usage');
}
