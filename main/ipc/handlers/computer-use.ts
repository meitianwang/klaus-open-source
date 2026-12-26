import type { ComputerUsePolicyService } from '../../services/computer-use/policy';
import type { FastCommandResult } from '../../services/computer-use/fast-commands';
import type { Json } from '../contract';
import { ChannelRegistry } from '../registry';
import { arg0 } from '../binary';

export interface ComputerUseCompanionControlHandlers {
  fastCommand(payload: { text: string; sessionId?: string }): Promise<FastCommandResult>;
  resumeTurn(sessionId?: string): { ok: boolean; resumed: boolean; sessionId?: string; feedback?: string };
  stopTurn(sessionId?: string): { ok: boolean; stopped: boolean; sessionId?: string; feedback?: string };
  controlState(sessionId?: string): {
    mode: 'new-conversation' | 'control-companion';
    sessionId?: string;
    status?: 'controlling' | 'guiding' | 'paused';
    guideCount: number;
    appName?: string;
  };
}

function optionalSessionId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const raw = (payload as Record<string, unknown>).sessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function registerComputerUseSettingsHandlers(
  registry: ChannelRegistry,
  service: ComputerUsePolicyService,
  listApps?: () => Promise<Json>,
  appDetails?: (app: string) => Promise<Json>,
  clearScreenGuide?: (sessionId?: string) => number,
  companion?: ComputerUseCompanionControlHandlers,
): void {
  registry.registerAll({
    'settings:computer-use:get': () => service.get() as unknown as Json,
    'settings:computer-use:set-enabled': async context => await service.setEnabled(arg0(context.args)) as unknown as Json,
    'settings:computer-use:set-pointer-speed': async context => await service.setPointerSpeed(arg0(context.args)) as unknown as Json,
    'settings:computer-use:set-yield-on-input': async context => await service.setYieldOnInput(arg0(context.args)) as unknown as Json,
    'settings:computer-use:clear-screen-guide': context => {
      const sessionId = optionalSessionId(arg0(context.args));
      const clearedCount = clearScreenGuide ? clearScreenGuide(sessionId) : 0;
      return { ok: true, clearedCount } as unknown as Json;
    },
    'settings:computer-use:add-allowed-app': context => service.addAllowedApp(arg0(context.args)) as unknown as Json,
    'settings:computer-use:remove-allowed-app': context => service.removeAllowedApp(arg0(context.args)) as unknown as Json,
    'settings:computer-use:list-apps': async () => {
      if (!listApps) throw new Error('Application list is unavailable');
      const result = await listApps();
      return (result && typeof result === 'object' && !Array.isArray(result) ? result : { apps: [] }) as Json;
    },
    'settings:computer-use:app-details': async context => {
      const payload = arg0(context.args);
      const app = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.app : undefined;
      if (typeof app !== 'string' || !service.get().allowedApps.includes(app)) throw new Error('Unknown saved application');
      return appDetails ? appDetails(app) : { name: app };
    },
    'computer-use:fast-command': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const text = typeof row.text === 'string' ? row.text : '';
      const sessionId = optionalSessionId(row);
      if (!companion) return { handled: false, reason: 'inactive' } as unknown as Json;
      return await companion.fastCommand({ text, ...(sessionId ? { sessionId } : {}) }) as unknown as Json;
    },
    'computer-use:resume-turn': context => {
      const sessionId = optionalSessionId(arg0(context.args));
      if (!companion) return { ok: false, resumed: false } as unknown as Json;
      return companion.resumeTurn(sessionId) as unknown as Json;
    },
    'computer-use:stop-turn': context => {
      const sessionId = optionalSessionId(arg0(context.args));
      if (!companion) return { ok: false, stopped: false } as unknown as Json;
      return companion.stopTurn(sessionId) as unknown as Json;
    },
    'computer-use:control-state': context => {
      const sessionId = optionalSessionId(arg0(context.args));
      if (!companion) return { mode: 'new-conversation', guideCount: 0 } as unknown as Json;
      return companion.controlState(sessionId) as unknown as Json;
    },
  }, 'computer-use-settings');
}
