import type { ComputerUsePolicyService } from '../../services/computer-use/policy';
import { listLocalSpeechVoices, type ListLocalSpeechVoicesResult } from '../../services/computer-use/local-voices';
import type { FastCommandResult } from '../../services/computer-use/fast-commands';
import type {
  ComputerUseLedgerEntry,
  ComputerUseLedgerListOptions,
  ComputerUseUndoResult,
} from '../../services/computer-use/action-ledger';
import type { QuotaGuardDecision } from '../../services/computer-use/quota-guard';
import type { TaskNoteItem } from '../../services/computer-use/task-notes';
import type { ComputerUseDiagnosticsSnapshot } from '../../services/computer-use/diagnostics-trace';
import type { ArchivedSessionSummary } from '../../services/computer-use/session-archive';
import { listBorrowedShortcuts, type ShortcutBorrowSource, type ShortcutState } from '../../app/shortcuts';
import type { QuickInputTurnReceipt } from '../../app/quick-input';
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
    pointerSpeed?: 'slow' | 'medium' | 'fast';
    keepActiveOnHide?: boolean;
    companionEnabled?: boolean;
    lastReceipt?: QuickInputTurnReceipt;
  };
  quotaGuardRespond?(payload: {
    promptId: string;
    decision: QuotaGuardDecision;
    targetModel?: string;
  }): Promise<{ ok: true }>;
  ledgerList?(options?: ComputerUseLedgerListOptions): ComputerUseLedgerEntry[];
  ledgerUndo?(entryId: string): Promise<ComputerUseUndoResult>;
  ledgerClear?(): { ok: true; removedFiles: number };
  onWorkspaceOptionsUpdated?(): void;
  taskNotesList?(sessionId?: string): TaskNoteItem[];
  taskNotesUpsert?(payload: { sessionId: string; id?: string; title: string; content: string }): { note: TaskNoteItem; clamped: boolean };
  taskNotesRemove?(noteId: string): { ok: boolean };
  clearCompletedHistory?(): { ok: true; removedNotes: number; keptNotes: number; removedLedgerEntries: number; keptLedgerEntries: number; prunedArchiveSessions: number };
  diagnosticsGet?(): ComputerUseDiagnosticsSnapshot;
  clearHourlyStats?(): { ok: true; clearedBuckets: number };
  resetOnboardingAndTcc?(): Promise<{ ok: boolean; resetServices: string[]; error?: string }>;
  diagnosticsOpenDir?(): Promise<{ ok: boolean; path?: string; error?: string }>;
  archiveList?(): ArchivedSessionSummary[];
  archivePickDir?(): Promise<{ ok: boolean; path?: string; canceled?: boolean }>;
  shortcutConflicts?(): ShortcutState[];
  applySafeShortcut?(slot: 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop', accelerator: string): Promise<{ ok: boolean; state?: ShortcutState; error?: string }>;
  borrowShortcut?(source: ShortcutBorrowSource): Promise<{ ok: boolean; error?: string }>;
  restoreShortcut?(source?: ShortcutBorrowSource): Promise<{ ok: boolean; restored: ShortcutBorrowSource[] }>;
  openCompanion?(): Promise<{ ok: boolean; error?: string }>;
  listVoices?(): Promise<ListLocalSpeechVoicesResult>;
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
    'settings:computer-use:set-routing': async context => await service.setRouting(arg0(context.args)) as unknown as Json,
    'settings:computer-use:set-quota-guard': async context => await service.setQuotaGuard(arg0(context.args)) as unknown as Json,
    'settings:computer-use:set-custom-rules': async context => await service.setCustomRules(arg0(context.args)) as unknown as Json,
    'settings:computer-use:reset-custom-rules': async () => await service.resetCustomRules() as unknown as Json,
    'settings:computer-use:set-workspace-options': async context => {
      const result = await service.setWorkspaceOptions(arg0(context.args));
      companion?.onWorkspaceOptionsUpdated?.();
      return result as unknown as Json;
    },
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
    'settings:computer-use:list-voices': async () => {
      const result = companion?.listVoices ? await companion.listVoices() : await listLocalSpeechVoices();
      return result as unknown as Json;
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
    'computer-use:quota-guard:respond': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      if (!companion?.quotaGuardRespond) throw new Error('Quota guard handler is unavailable');
      return await companion.quotaGuardRespond({
        promptId: typeof row.promptId === 'string' ? row.promptId : '',
        decision: row.decision as QuotaGuardDecision,
        ...(typeof row.targetModel === 'string' ? { targetModel: row.targetModel } : {}),
      }) as unknown as Json;
    },
    'computer-use:ledger:list': context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const sessionId = optionalSessionId(row);
      const limit = typeof row.limit === 'number' && Number.isFinite(row.limit) ? Math.floor(row.limit) : undefined;
      const entries = companion?.ledgerList ? companion.ledgerList({ ...(sessionId ? { sessionId } : {}), ...(limit ? { limit } : {}) }) : [];
      return { entries } as unknown as Json;
    },
    'computer-use:ledger:undo': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const entryId = typeof row.entryId === 'string' ? row.entryId : '';
      if (!companion?.ledgerUndo) {
        return { ok: false, kind: 'not_found', message: 'Action ledger undo is unavailable.' } as unknown as Json;
      }
      return await companion.ledgerUndo(entryId) as unknown as Json;
    },
    'computer-use:ledger:clear': () => {
      if (!companion?.ledgerClear) return { ok: true, removedFiles: 0 } as unknown as Json;
      return companion.ledgerClear() as unknown as Json;
    },
    'computer-use:task-notes:list': context => {
      const sessionId = optionalSessionId(arg0(context.args));
      const notes = companion?.taskNotesList ? companion.taskNotesList(sessionId) : [];
      return { notes } as unknown as Json;
    },
    'computer-use:set-pointer-speed': async context => await service.setPointerSpeed(arg0(context.args)) as unknown as Json,
    'computer-use:task-notes:upsert': context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      if (!companion?.taskNotesUpsert) throw new Error('Task notes service is unavailable');
      const sessionId = typeof row.sessionId === 'string' && row.sessionId.trim() ? row.sessionId.trim() : 'default';
      const title = typeof row.title === 'string' ? row.title : '';
      const content = typeof row.content === 'string' ? row.content : '';
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : undefined;
      return companion.taskNotesUpsert({ sessionId, ...(id ? { id } : {}), title, content }) as unknown as Json;
    },
    'computer-use:task-notes:remove': context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const noteId = typeof row.noteId === 'string' ? row.noteId : '';
      if (!companion?.taskNotesRemove) return { ok: false } as unknown as Json;
      return companion.taskNotesRemove(noteId) as unknown as Json;
    },
    'computer-use:history:clear-completed': () => {
      if (!companion?.clearCompletedHistory) {
        return { ok: true, removedNotes: 0, keptNotes: 0, removedLedgerEntries: 0, keptLedgerEntries: 0, prunedArchiveSessions: 0 } as unknown as Json;
      }
      return companion.clearCompletedHistory() as unknown as Json;
    },
    'computer-use:diagnostics:get': () => {
      if (!companion?.diagnosticsGet) return { available: false } as unknown as Json;
      return companion.diagnosticsGet() as unknown as Json;
    },
    'computer-use:hourly-stats:clear': () => {
      if (!companion?.clearHourlyStats) return { ok: true, clearedBuckets: 0 } as unknown as Json;
      return companion.clearHourlyStats() as unknown as Json;
    },
    'computer-use:reset-onboarding-tcc': async () => {
      await service.setWorkspaceOptions({ companionOnboardingCompleted: false });
      companion?.onWorkspaceOptionsUpdated?.();
      if (!companion?.resetOnboardingAndTcc) {
        return { ok: true, resetServices: [] } as unknown as Json;
      }
      return await companion.resetOnboardingAndTcc() as unknown as Json;
    },
    'computer-use:diagnostics:open-dir': async () => {
      if (!companion?.diagnosticsOpenDir) return { ok: false, error: 'Diagnostics folder is unavailable' } as unknown as Json;
      return await companion.diagnosticsOpenDir() as unknown as Json;
    },
    'computer-use:archive:list': () => {
      const sessions = companion?.archiveList ? companion.archiveList() : [];
      return { sessions } as unknown as Json;
    },
    'computer-use:archive:pick-dir': async () => {
      if (!companion?.archivePickDir) return { ok: false, canceled: true } as unknown as Json;
      return await companion.archivePickDir() as unknown as Json;
    },
    'computer-use:shortcuts:conflicts': () => {
      const states = companion?.shortcutConflicts ? companion.shortcutConflicts() : [];
      const borrowed = listBorrowedShortcuts().map(record => record.source);
      return { states, borrowed } as unknown as Json;
    },
    'computer-use:shortcuts:apply-safe': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const slot = row.slot === 'main' || row.slot === 'quickInput' || row.slot === 'screenCompanion' || row.slot === 'screenCompanionStop'
        ? row.slot
        : 'screenCompanion';
      const accelerator = typeof row.accelerator === 'string' ? row.accelerator.trim() : '';
      if (!accelerator || !companion?.applySafeShortcut) return { ok: false, error: 'Shortcut update is unavailable' } as unknown as Json;
      return await companion.applySafeShortcut(slot, accelerator) as unknown as Json;
    },
    'computer-use:shortcuts:borrow': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const src = row.source;
      if (src !== 'raycast' && src !== 'alfred' && src !== 'spotlight' && src !== 'claude') {
        return { ok: false, error: 'Unsupported shortcut source' } as unknown as Json;
      }
      if (!companion?.borrowShortcut) return { ok: false, error: 'Shortcut borrow is unavailable' } as unknown as Json;
      return await companion.borrowShortcut(src) as unknown as Json;
    },
    'computer-use:shortcuts:restore': async context => {
      const payload = arg0(context.args);
      const row = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const src = row.source;
      const validSource = src === 'raycast' || src === 'alfred' || src === 'spotlight' || src === 'claude' ? src : undefined;
      if (!companion?.restoreShortcut) return { ok: false, restored: [] } as unknown as Json;
      return await companion.restoreShortcut(validSource) as unknown as Json;
    },
    'computer-use:open-companion': async () => {
      if (!companion?.openCompanion) return { ok: false, error: 'Quick input companion is unavailable' } as unknown as Json;
      return await companion.openCompanion() as unknown as Json;
    },
  }, 'computer-use-settings');
}
