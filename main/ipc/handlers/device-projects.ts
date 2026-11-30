import { ChannelRegistry } from '../registry';
import { object } from '../../services/service-types';
import { DeviceProjectService, type DeviceProjectDeps } from '../../services/device-projects';

export function registerDeviceProjectHandlers(registry: ChannelRegistry, deps: DeviceProjectDeps): DeviceProjectService {
  const service = new DeviceProjectService(deps);
  registry.registerAll({
    'device-projects:context': context => service.context(object(context.args[0])),
    'device-projects:browse': context => service.browse(object(context.args[0])),
    'device-projects:validate': context => service.validate(object(context.args[0])),
    'device-projects:register-target': context => service.registerTarget(object(context.args[0]), context.assertCurrent),
    'device-projects:add': context => service.add(object(context.args[0]), context.assertCurrent),
    'device-projects:clone': context => service.clone(object(context.args[0]), context.assertCurrent),
  }, 'device-projects');
  return service;
}
