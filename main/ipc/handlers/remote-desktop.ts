import type { ChannelRegistry } from '../registry';
import { object, string } from '../../services/service-types';
import type { RemoteDesktopClient } from '../../services/remote-desktop-client';

export const REMOTE_DESKTOP_CHANNELS = [
  'remote-desktop:hosts',
  'remote-desktop:bootstrap',
  'remote-desktop:cached-read',
  'remote-desktop:invoke',
  'remote-desktop:cancel',
  'remote-desktop:reconnect',
  'remote-desktop:disconnect',
  'remote-desktop:upload-path',
] as const;

export function registerRemoteDesktopHandlers(registry: ChannelRegistry, client: RemoteDesktopClient): void {
  registry.register('remote-desktop:hosts', context => client.hosts(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:bootstrap', () => client.cachedBootstrap(), 'remote-desktop');
  registry.register('remote-desktop:cached-read', context => client.cachedRead(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:invoke', context => client.invoke(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:cancel', context => client.cancel(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:reconnect', context => client.reconnect(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:upload-path', context => client.uploadPath(object(context.args[0])), 'remote-desktop');
  registry.register('remote-desktop:disconnect', context => {
    const arg = context.args[0];
    if (typeof arg === 'string') return client.disconnect({ hostId: arg, forget: true });
    const payload = object(arg);
    const hostId = string(payload.hostId);
    return client.disconnect(hostId ? { hostId, forget: payload.forget !== false } : undefined);
  }, 'remote-desktop');
}
