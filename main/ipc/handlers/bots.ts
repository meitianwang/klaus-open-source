import type { Json } from '../contract';
import { payload } from '../arguments';
import { ChannelRegistry, IpcHandlerError } from '../registry';
import type { BotsService } from '../../services/bots';

function assertMainWindow(context: { role: string; assertCurrent?: () => void }): void {
  if (context.role !== 'main') {
    throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Bots management is available in the main window');
  }
  context.assertCurrent?.();
}

export function registerBotsHandlers(registry: ChannelRegistry, service: BotsService): void {
  registry.register('bots:list', async context => {
    assertMainWindow(context);
    return service.list() as unknown as Json;
  }, 'bots');

  registry.register('bots:create', async context => {
    assertMainWindow(context);
    const result = await service.create(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:update', async context => {
    assertMainWindow(context);
    const result = await service.update(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:delete', async context => {
    assertMainWindow(context);
    const result = await service.delete(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:reorder', async context => {
    assertMainWindow(context);
    const result = service.reorder(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:ensure-home-session', async context => {
    assertMainWindow(context);
    const args = payload(context);
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    if (!id) throw new IpcHandlerError('INVALID_ARGUMENT', 'Bot id is required');
    const reset = args?.reset === true;
    const forgetWork = args?.forgetWork === true;
    const result = await service.ensureHomeSession(id, { reset, forgetWork });
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:read-memory', async context => {
    assertMainWindow(context);
    return service.readMemory(payload(context)) as unknown as Json;
  }, 'bots');

  registry.register('bots:write-memory', async context => {
    assertMainWindow(context);
    const result = await service.writeMemory(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:activity', async context => {
    assertMainWindow(context);
    const result = await service.activity(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:item-upsert', async context => {
    assertMainWindow(context);
    const result = service.upsertItem(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:item-delete', async context => {
    assertMainWindow(context);
    const result = service.deleteItem(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:set-connector', async context => {
    assertMainWindow(context);
    const result = await service.setConnectorForBot(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:look-now', async context => {
    assertMainWindow(context);
    const result = await service.lookNow(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:look-stop', async context => {
    assertMainWindow(context);
    const result = await service.stopLook(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:suggestion-start', async context => {
    assertMainWindow(context);
    const result = await service.startSuggestion(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:suggestion-dismiss', async context => {
    assertMainWindow(context);
    const result = service.dismissSuggestion(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:up-next-seen', async context => {
    assertMainWindow(context);
    const result = service.markUpNextSeen(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-list', async context => {
    assertMainWindow(context);
    return service.listGroups() as unknown as Json;
  }, 'bots');

  registry.register('bots:group-room', async context => {
    assertMainWindow(context);
    return service.getGroupRoom(payload(context)) as unknown as Json;
  }, 'bots');

  registry.register('bots:group-create', async context => {
    assertMainWindow(context);
    const result = await service.createGroup(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-update', async context => {
    assertMainWindow(context);
    const result = await service.updateGroup(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-delete', async context => {
    assertMainWindow(context);
    const result = await service.deleteGroup(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-reorder', async context => {
    assertMainWindow(context);
    const result = service.reorderGroups(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-mark-read', async context => {
    assertMainWindow(context);
    const result = service.markGroupRead(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-send', async context => {
    assertMainWindow(context);
    const result = await service.sendGroupMessage(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:group-stop', async context => {
    assertMainWindow(context);
    const result = await service.stopGroup(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:followup-check-cancel', async context => {
    assertMainWindow(context);
    const result = await service.cancelFollowupCheck(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:proactive-watch-suggest-topics', async context => {
    assertMainWindow(context);
    const result = service.suggestProactiveWatchTopics(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:proactive-watch-run-now', async context => {
    assertMainWindow(context);
    const result = await service.runProactiveWatchNow(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:proactive-watch-stop', async context => {
    assertMainWindow(context);
    const result = await service.stopProactiveWatch(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');

  registry.register('bots:proactive-watch-mute', async context => {
    assertMainWindow(context);
    const result = service.muteProactiveWatch(payload(context));
    context.assertCurrent?.();
    return result as unknown as Json;
  }, 'bots');
}
