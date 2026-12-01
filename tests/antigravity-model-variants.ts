import { buildSessionInitAsync } from '../main/services/session-init';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor, type Harness } from './harness';
import type { Json } from '../main/ipc/contract';
import { ComposerService } from '../main/services/composer';
import { sourceTierCatalog, validateTierTarget } from '../main/services/model-tier-catalog';
import { MobileModelConfigProjection, applyModelPreference } from '../main/services/mobile/model-config';
import { readSessionModel, readSessionThinkingLevel, readSessionUltraMode, setSessionModel, setSessionThinkingLevel } from '../main/services/session-store';
import { antigravityThinkingLevels, antigravityVariantForThinking, pickAntigravityModelMetadata } from '../shared/antigravity-model-catalog';
import { modelOptionForValue, modelOptionHasValue } from '../shared/cursor-model-catalog';
import { object, type EngineRequest, type JsonObject } from '../main/services/service-types';
import type { EngineSettings } from '../main/services/engine-settings';
import { kvGet, kvSet, withSettingsDb } from '../main/services/settings';
import { ModelFeatureSettings } from '../main/services/model-features';
import { modelReference, readModelTierMapping } from '../main/services/model-tier-settings';

export function registerAntigravityModelVariantTests(h: Harness): void {
  const model = (level: string) => `antigravity:gemini-3.8-flash-${level}`;
  const engine = { providers: async () => ({}) } as unknown as EngineSettings;
  async function fixture(changed: (root: string, change: unknown) => Promise<void> | void = () => {}, beforeCatalog?: () => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'klaus-model-variants-'));
    const vector = JSON.parse(await readFile(join(__dirname, '../../contracts/vectors/antigravity-model-variants.json'), 'utf8'));
    const entries: JsonObject[] = vector.entries;
    // A real reply can carry catalog provenance beside its rows; tests toggle
    // this flag to stand in for the bundled baseline.
    const reply: JsonObject = { models: entries };
    const request: EngineRequest = async (method, raw) => {
      const params = object(raw);
      if (method === 'antigravity/models') { await beforeCatalog?.(); return reply; }
      if (method === 'model/selection/resolve') return {
        source: 'antigravity',
        selection: params.selection === vector.placeholderRecovery.stored ? vector.placeholderRecovery.accountDefault
          : params.selection === vector.placeholderRecovery.sameFamily.stored ? vector.placeholderRecovery.sameFamily.resolved
          : params.selection === 'auto' ? model('high') : params.selection ?? '',
      };
      throw new Error('Unexpected fixture request: ' + method);
    };
    const service = new ComposerService({ configRoot: root, engineSettings: engine, request, push: () => {}, onSessionConfigChanged: change => changed(root, change) });
    return { root, entries, reply, request, service, placeholder: vector.placeholderRecovery as { stored: string; accountDefault: string }, close: () => rm(root, { recursive: true, force: true }) };
  }

  h.test('declared model variants form one menu row and keep every saved concrete selection', async () => {
    const f = await fixture();
    try {
      const rows = (await f.service.options('antigravity')).map(object);
      const family = rows.filter(row => row.label === 'Gemini 3.8 Flash');
      assert.equal(family.length, 1);
      assert.equal(family[0]!.value, model('high'));
      assert.deepEqual(family[0]!.supportedThinkingLevels, ['low', 'medium', 'high']);
      for (const level of ['low', 'medium', 'high']) {
        const selected = object(modelOptionForValue(rows, model(level)));
        assert.equal(selected.value, model(level)); assert.equal(selected.defaultThinkingLevel, level);
        assert.equal(selected.label, 'Gemini 3.8 Flash');
        assert(modelOptionHasValue(family[0], model(level).slice('antigravity:'.length)));
      }
      // Grouped families strip the effort suffix; a lone declared variant keeps
      // the service label, and the curation flag rides the grouped row.
      assert(!rows.some(row => Array.isArray(row.antigravityVariants) && /\((?:High|Medium|Low|Thinking)\)$/.test(String(row.label))));
      assert(rows.some(row => String(row.label) === 'GPT-OSS 120B (Medium)' && !row.antigravityVariants));
      assert.equal(family[0]!.inRecommendedSort, true);
      assert(!rows.some(row => ['antigravity:chat_20706', 'antigravity:gemini-3.1-flash-image', 'antigravity:gemini-3.5-flash-lite'].includes(String(row.value))));
      const lite = rows.filter(row => row.label === 'Gemini 3.5 Flash Lite');
      assert.equal(lite.length, 1);
      assert.equal(lite[0]!.description, lite[0]!.label);
      assert.deepEqual(lite[0]!.supportedThinkingLevels, ['low']);
      for (const key of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash-thinking']) {
        const selected = object(modelOptionForValue(rows, `antigravity:${key}`));
        assert.equal(selected.label, 'Gemini 3.5 Flash Lite');
        assert.equal(selected.value, `antigravity:${key}`);
        setSessionModel('lite', `antigravity:${key}`, 'antigravity', f.root);
        await f.service.setThinking({ sessionId: 'lite', level: 'low' });
        assert.equal(readSessionModel('lite', f.root).mode, `antigravity:${key}`);
      }
      assert(!rows.some(row => row.description !== row.label && typeof row.description === 'string' && /^gemini-/.test(row.description)));
    } finally { await f.close(); }
  });

  h.test('protocol members determine reasoning and mismatched metadata cannot rewrite a model', async () => {
    const f = await fixture();
    try {
      const rows = (await f.service.options('antigravity')).map(object);
      const family = object(rows.find(row => row.label === 'Gemini 3.5 Flash'));
      const metadata = pickAntigravityModelMetadata(family);
      assert.equal(antigravityVariantForThinking(metadata, 'antigravity:gemini-3-flash-agent', 'medium')?.value, 'antigravity:gemini-3.5-flash-low');
      assert.equal(antigravityVariantForThinking(metadata, 'antigravity:gemini-3-flash-agent', 'low')?.value, 'antigravity:gemini-3.5-flash-extra-low');
      assert.equal(antigravityVariantForThinking(metadata, 'antigravity:gemini-3-flash-agent', 'off'), undefined);
      object(f.entries.find(entry => entry.key === 'gemini-3.8-flash-medium')).providerMetadata = { thinkingBudget: 9000 };
      const changed = (await f.service.options('antigravity')).map(object);
      assert.equal(object(modelOptionForValue(changed, model('medium'))).antigravityFamilyId, undefined);
      assert(changed.some(row => row.value === model('medium')));
      f.entries.push({ key: 'future-high', display_name: 'Future Model (High)', capabilities: {} });
      assert((await f.service.options('antigravity')).some(row => object(row).value === 'antigravity:future-high'));
    } finally { await f.close(); }
  });

  h.test('reasoning changes atomically switch concrete IDs and retain independent sessions and Ultra', async () => {
    const observed: unknown[] = [];
    const f = await fixture((root, change) => { observed.push({ change, model: readSessionModel('main', root).mode, level: readSessionThinkingLevel('main', root) }); });
    try {
      setSessionModel('main', model('high'), 'antigravity', f.root);
      setSessionModel('side', model('high'), 'antigravity', f.root);
      setSessionThinkingLevel('main', 'off', f.root);
      assert.equal(object(await f.service.getThinking('main')).level, 'high');
      for (const level of ['low', 'medium', 'high']) {
        await f.service.setThinking({ sessionId: 'main', level });
        assert.equal(readSessionModel('main', f.root).mode, model(level));
        assert.equal(readSessionThinkingLevel('main', f.root), level);
        assert.equal(readSessionModel('side', f.root).mode, model('high'));
      }
      await f.service.setThinking({ sessionId: 'main', level: 'ultra' });
      assert.equal(readSessionModel('main', f.root).mode, model('high'));
      assert.equal(object(await f.service.getThinking('main')).level, 'high');
      assert.equal(readSessionThinkingLevel('main', f.root), 'high');
      assert.equal(readSessionUltraMode('main', f.root), true);
      assert.equal(readSessionUltraMode('side', f.root), false);
      assert(observed.every(raw => { const row = raw as { model: string; level: string }; return row.model === model(row.level); }));
      const before = readSessionModel('main', f.root);
      await assert.rejects(f.service.setThinking({ sessionId: 'main', level: 'off' }), /reasoning level is unavailable/);
      assert.deepEqual(readSessionModel('main', f.root), before);
    } finally { await f.close(); }
  });

  h.test('automatic defaults and combined phone selections resolve their concrete reasoning member', async () => {
    const f = await fixture();
    try {
      setSessionModel('main', 'auto', 'antigravity', f.root);
      assert.equal(object(await f.service.getThinking('main')).level, 'high');
      await f.service.setThinking({ sessionId: 'main', level: 'medium' });
      assert.equal(readSessionModel('main', f.root).mode, model('medium'));
      await f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: model('high'), thinkingLevel: 'low' });
      assert.equal(readSessionModel('main', f.root).mode, model('low'));
      assert.equal(readSessionThinkingLevel('main', f.root), 'low');
      setSessionThinkingLevel('main', 'off', f.root);
      await f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: model('high') });
      assert.equal(readSessionThinkingLevel('main', f.root), 'high');
    } finally { await f.close(); }
  });

  h.test('a baseline catalog cannot retire a remembered member and writes no preference', async () => {
    const f = await fixture();
    try {
      const contract = JSON.parse(await readFile(join(__dirname, '../../contracts/vectors/antigravity-catalog-read-vectors.json'), 'utf8'));
      f.reply[contract.baseline.field] = true;
      setSessionModel('', 'antigravity:live-only-model', 'antigravity', f.root);
      setSessionModel('main', 'codex:current', 'codex', f.root);
      const before = {
        session: readSessionModel('main', f.root),
        defaults: readSessionModel('', f.root),
        last: kvGet('composer.last_model:antigravity', f.root),
        main: kvGet('composer.main_model', f.root),
      };
      const calls: string[] = [];
      const service = new ComposerService({ configRoot: f.root, engineSettings: engine, push: () => {}, onSessionConfigChanged: () => {},
        request: async (method, params) => { calls.push(method); return f.request(method, params); } });
      await assert.rejects(service.setModel({ sessionId: 'main', source: 'antigravity', mode: 'auto' }),
        { code: contract.baseline.missingRemembered });
      assert.equal(contract.baseline.keepsPreferences, true);
      assert.deepEqual(readSessionModel('main', f.root), before.session);
      assert.deepEqual(readSessionModel('', f.root), before.defaults);
      assert.equal(kvGet('composer.last_model:antigravity', f.root), before.last);
      assert.equal(kvGet('composer.main_model', f.root), before.main);
      assert.equal(calls.filter(method => method === 'antigravity/models').length, 1);
      assert.equal(calls.filter(method => method === 'model/selection/resolve').length, 0,
        'baseline absence is decided from the catalog read alone');
    } finally { await f.close(); }
  });

  h.test('a baseline catalog still restores a member it lists', async () => {
    const f = await fixture();
    try {
      f.reply.catalogBaseline = true;
      setSessionModel('', model('high'), 'antigravity', f.root);
      setSessionModel('main', 'codex:current', 'codex', f.root);
      await f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('main', f.root).mode, model('high'));
      assert.equal(readSessionThinkingLevel('main', f.root), 'high');
      assert.equal(kvGet('composer.last_model:antigravity', f.root), model('high'));
    } finally { await f.close(); }
  });

  h.test('an account-authoritative catalog replaces a member it no longer lists', async () => {
    const f = await fixture();
    try {
      setSessionModel('', 'antigravity:live-only-model', 'antigravity', f.root);
      setSessionModel('main', 'codex:current', 'codex', f.root);
      await f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('main', f.root).mode, model('high'));
      assert.equal(kvGet('composer.last_model:antigravity', f.root), model('high'));
    } finally { await f.close(); }
  });

  h.test('a source switch reads the native catalog once and other sources never read it', async () => {
    const f = await fixture();
    try {
      // The contract declares where a catalog read may come from and what a
      // source switch costs; the assertions below read those counts from it
      // instead of repeating the numbers here.
      const contract = JSON.parse(await readFile(join(__dirname, '../../contracts/vectors/antigravity-catalog-read-vectors.json'), 'utf8'));
      assert.deepEqual(contract.readOrder, ['memory', 'account-disk', 'bundled']);
      assert.equal(contract.warm.networkBlocking, false);
      assert.equal(contract.cached.networkBlocking, false);
      assert.deepEqual(contract.refresh, { singleflight: true, cooldown: true, generationFence: true });
      const calls: string[] = [];
      const service = new ComposerService({ configRoot: f.root, engineSettings: engine, push: () => {}, onSessionConfigChanged: () => {},
        request: async (method, params) => { calls.push(method); return f.request(method, params); } });
      setSessionModel('', model('high'), 'antigravity', f.root);
      setSessionModel('main', 'codex:current', 'codex', f.root);
      await service.setModel({ sessionId: 'main', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('main', f.root).mode, model('high'));
      assert.equal(readSessionThinkingLevel('main', f.root), 'high');
      assert.equal(calls.filter(method => method === 'antigravity/models').length, contract.sourceSwitch.catalogReads,
        'restoring the remembered member and reading its variants share one catalog read');
      // A source that does not own this catalog must not pay for it.
      calls.length = 0;
      await service.setModel({ sessionId: 'main', source: 'codex', mode: 'auto' });
      assert.equal(readSessionModel('main', f.root).source, 'codex');
      assert.equal(calls.filter(method => method === 'antigravity/models').length, contract.otherSource.catalogReads);
    } finally { await f.close(); }
  });

  h.test('a source switch checks currency after each catalog read before writing', async () => {
    let started = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(() => {}, async () => { started = true; await gate; });
    try {
      setSessionModel('main', 'codex:current', 'codex', f.root);
      let checks = 0;
      const pending = f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: 'auto' }, () => {
        checks++;
        // The entry fence passes; only the fence after the catalog read sees the
        // newer selection, which proves the read itself cannot write past it.
        if (started) throw new Error('A newer model selection replaced this preparation');
      });
      await waitFor(() => started, 1000, 'native catalog read starts');
      release();
      await assert.rejects(pending, /newer model selection/);
      assert.equal(checks, 2, 'the fence runs right after the catalog read, before any selection is stored');
      assert.equal(readSessionModel('main', f.root).source, 'codex');
    } finally { release(); await f.close(); }
  });

  h.test('restored and inherited native selections use their declared thinking during inference preparation', async () => {
    const f = await fixture();
    try {
      setSessionModel('restored', model('medium'), 'antigravity', f.root);
      setSessionThinkingLevel('restored', 'off', f.root);
      const build = (id: string) => buildSessionInitAsync({ rendererId: id, cwd: f.root, configRoot: f.root }, { configRoot: f.root, request: f.request });
      let built = await build('restored');
      assert(built.ok); assert.equal(object(built.init.config).thinking, true); assert.equal(object(built.init.config).effort, 'medium');
      assert.equal(readSessionThinkingLevel('restored', f.root), 'off', 'preparing inference does not overwrite stored preferences');
      setSessionModel('', 'auto', 'antigravity', f.root);
      setSessionThinkingLevel('', 'off', f.root);
      built = await build('new');
      assert(built.ok); assert.equal(built.selection, model('high')); assert.equal(object(built.init.config).effort, 'high');
      await f.service.setUltraMode({ sessionId: 'restored', enabled: true });
      built = await build('restored');
      assert(built.ok); assert.equal(object(built.init.config).effort, 'medium');
      assert.equal(object(built.init.config).ultraMode, true);
      assert.equal(readSessionThinkingLevel('restored', f.root), 'off');
      setSessionModel('unknown', 'antigravity:future-model', 'antigravity', f.root);
      setSessionThinkingLevel('unknown', 'off', f.root);
      built = await build('unknown');
      assert(built.ok); assert.equal(object(built.init.config).thinking, false);
    } finally { await f.close(); }
  });

  h.test('saved placeholders are hidden and resolved by the engine before display, inference, and source activation', async () => {
    const f = await fixture();
    try {
      const { stored, accountDefault } = f.placeholder;
      f.entries.push({ key: stored.slice('antigravity:'.length), display_name: 'Unavailable placeholder' });
      setSessionModel('legacy', stored, 'antigravity', f.root);
      assert.equal(modelOptionForValue(await f.service.options('antigravity'), stored), undefined);
      assert.equal(object(await f.service.getModel('legacy')).resolvedMode, accountDefault);
      const built = await buildSessionInitAsync({ rendererId: 'legacy', cwd: f.root, configRoot: f.root }, { configRoot: f.root, request: f.request });
      assert(built.ok); assert.equal(built.selection, accountDefault);
      assert.equal(readSessionModel('legacy', f.root).mode, stored, 'passive reads preserve the original placeholder for account changes');

      await f.service.setModel({ sessionId: 'legacy', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('legacy', f.root).mode, accountDefault);
      await f.service.setModel({ sessionId: 'explicit', source: 'antigravity', mode: stored });
      assert.equal(readSessionModel('explicit', f.root).mode, accountDefault);
    } finally { await f.close(); }
  });

  h.test('failed model publication rolls back both the native member and thinking selection', async () => {
    const f = await fixture(() => { throw new Error('Publication rejected'); });
    try {
      setSessionModel('main', model('high'), 'antigravity', f.root);
      setSessionThinkingLevel('main', 'high', f.root);
      const defaults = readSessionModel('', f.root);
      await assert.rejects(f.service.setThinking({ sessionId: 'main', level: 'low' }), /Publication rejected/);
      assert.equal(readSessionModel('main', f.root).mode, model('high'));
      assert.equal(readSessionThinkingLevel('main', f.root), 'high');
      assert.deepEqual(readSessionModel('', f.root), defaults);
    } finally { await f.close(); }
  });

  h.test('a delayed reasoning edit cannot overwrite a newer model selection', async () => {
    let started = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = await fixture(() => {}, async () => { started = true; await gate; });
    try {
      setSessionModel('main', model('high'), 'antigravity', f.root);
      const pending = f.service.setThinking({ sessionId: 'main', level: 'low' });
      await waitFor(() => started, 1000, 'native model catalog starts');
      setSessionModel('main', model('medium'), 'antigravity', f.root);
      release();
      await assert.rejects(pending, /selected model changed/);
      assert.equal(readSessionModel('main', f.root).mode, model('medium'));
    } finally { release(); await f.close(); }
  });

  h.test('known members remain selectable with truthful account state through thinking, tiers and mobile catalogs', async () => {
    const f = await fixture();
    try {
      const low = object(f.entries.find(entry => entry.key === 'gemini-3.8-flash-low'));
      low.disabled = true; low.unavailableReason = 'Account restricted';
      const medium = object(f.entries.find(entry => entry.key === 'gemini-3.8-flash-medium'));
      medium.capabilities = { mediaInputMimeTypes: ['video/mp4'] };
      const restrictedLite = object(f.entries.find(entry => entry.key === 'gemini-2.5-flash'));
      restrictedLite.disabled = true; restrictedLite.unavailableReason = 'Account restricted';
      const rows = (await f.service.options('antigravity')).map(object);
      const lite = rows.filter(row => row.label === 'Gemini 3.5 Flash Lite');
      assert.equal(lite.length, 1);
      assert.equal(lite[0]!.value, 'antigravity:gemini-2.5-flash-lite');
      assert.equal(object(modelOptionForValue(rows, 'antigravity:gemini-2.5-flash')).available, false);
      assert.equal(object(modelOptionForValue(rows, 'antigravity:gemini-2.5-flash')).reason, 'Account restricted');
      assert.equal(object(modelOptionForValue(rows, model('low'))).available, false);
      assert.equal(object(modelOptionForValue(rows, model('low'))).reason, 'Account restricted');
      assert.deepEqual(object(modelOptionForValue(rows, model('medium'))).mediaInputMimeTypes, ['video/mp4']);
      setSessionModel('main', model('high'), 'antigravity', f.root);
      await f.service.setThinking({ sessionId: 'main', level: 'low' });
      assert.equal(readSessionModel('main', f.root).mode, model('low'));
      await f.service.setModel({ sessionId: 'main', source: 'antigravity', mode: model('low') });
      assert.equal(readSessionModel('main', f.root).mode, model('low'));
      const deps = { configRoot: f.root, engine, request: f.request, sourceStatus: async () => ({ loggedIn: true }) };
      const tier = await sourceTierCatalog('antigravity', deps);
      assert.equal(object(modelOptionForValue(tier.options as JsonObject[], 'gemini-3.8-flash-medium')).modelId, 'gemini-3.8-flash-medium');
      await validateTierTarget({ source: 'antigravity', modelId: 'gemini-3.8-flash-medium' }, deps);
      await validateTierTarget({ source: 'antigravity', modelId: 'gemini-3.8-flash-low' }, deps);
      await assert.rejects(validateTierTarget({ source: 'antigravity', modelId: 'unknown-member' }, deps));
      await assert.rejects(validateTierTarget({ source: 'antigravity', modelId: 'gemini-3.8-flash-low' }, { ...deps, sourceStatus: async () => ({ loggedIn: false }) }));
      const mobile = new MobileModelConfigProjection(async (channel): Promise<Json> => channel === 'session:get-main-model-options' ? { options: rows } : { loggedIn: true });
      const phoneRows = await mobile.models('antigravity');
      assert.equal(object(modelOptionForValue(phoneRows, model('medium'))).value, model('medium'));
      assert.equal(object(modelOptionForValue(phoneRows, model('low'))).available, false);
      assert(phoneRows.every(row => row.description === undefined));
      const preference = { source: 'antigravity', selection: model('low'), thinkingLevel: 'low' };
      await mobile.validate(preference);
      await applyModelPreference(async (channel, payload) => {
        assert.equal(channel, 'session:set-main-model');
        return f.service.setModel(object(payload));
      }, 'phone', preference);
      assert.equal(readSessionModel('phone', f.root).mode, model('low'));
      await assert.rejects(mobile.validate({ ...preference, selection: 'antigravity:unknown-member' }));
      const signedOut = new MobileModelConfigProjection(async (channel): Promise<Json> => channel === 'session:get-main-model-options' ? { options: rows } : { loggedIn: false });
      await assert.rejects(signedOut.validate(preference));
      const other = new MobileModelConfigProjection(async (channel): Promise<Json> => channel === 'session:get-main-model-options' ? { options: [{ value: 'codex:restricted', available: false }] } : { loggedIn: true });
      await other.validate({ source: 'codex', selection: 'codex:restricted', thinkingLevel: 'high' });
      const paid = rows.find(row => row.label === 'Gemini 4 Argon')!;
      assert.equal(paid.available, false);
      assert.deepEqual(antigravityThinkingLevels(pickAntigravityModelMetadata(paid), String(paid.value)), ['low', 'medium', 'high']);
      const allRestricted = await sourceTierCatalog('antigravity', { ...deps, request: async (method): Promise<Json> => {
        assert.equal(method, 'antigravity/models');
        return { models: f.entries.map(entry => ({ ...entry, disabled: true })) };
      } });
      assert.equal(allRestricted.status, 'ready');
      assert((allRestricted.options as JsonObject[]).every(row => row.available === false));
    } finally { await f.close(); }
  });

  h.test('multi-step harness aliases stay out of pickers and migrate saved selections onto concrete chat models', async () => {
    const f = await fixture();
    try {
      f.entries.push(
        { key: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 3, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-hydrogen-xhigh', display_name: 'Gemini 4 Hydrogen (XHigh)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 100, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-pro-orchestrator', display_name: 'Orchestrator (Carbon)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 3, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-pro-orchestrator-argon', display_name: 'Orchestrator (Argon)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 3, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-flash-worker-agy', display_name: 'Gemini 4 Hydrogen (Orchestrator)', providerMetadata: { thinkingLevel: 100, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-carbon-disabled', display_name: 'Gemini 4 Carbon', disabled: true, unavailable: true, available: false, inRecommendedSort: true, providerMetadata: { supportsThinking: false, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-argon-disabled', display_name: 'Gemini 4 Argon', disabled: true, unavailable: true, available: false, inRecommendedSort: true, providerMetadata: { supportsThinking: false, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-hydrogen-disabled', display_name: 'Gemini 4 Hydrogen', disabled: true, unavailable: true, available: false, inRecommendedSort: true, providerMetadata: { supportsThinking: false, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
      );

      const rows = (await f.service.options('antigravity')).map(object);
      for (const alias of [
        'antigravity:gemini-pro-orchestrator',
        'antigravity:gemini-pro-orchestrator-argon',
        'antigravity:gemini-flash-worker-agy',
        'antigravity:gemini-4-carbon-disabled',
        'antigravity:gemini-4-argon-disabled',
        'antigravity:gemini-4-hydrogen-disabled',
      ]) {
        assert.equal(modelOptionForValue(rows, alias), undefined, `${alias} must not appear in picker options`);
      }
      assert(modelOptionForValue(rows, 'antigravity:gemini-4-carbon-high'));
      assert(modelOptionForValue(rows, 'antigravity:gemini-4-argon-high'));
      assert(modelOptionForValue(rows, 'antigravity:gemini-4-hydrogen-xhigh'));

      const tier = await sourceTierCatalog('antigravity', { configRoot: f.root, engine, request: f.request, sourceStatus: async () => ({ loggedIn: true }) });
      const tierRows = tier.options as JsonObject[];
      for (const alias of ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-flash-worker-agy']) {
        assert.equal(modelOptionForValue(tierRows, alias), undefined, `${alias} must not appear in tier options`);
      }

      assert.deepEqual(modelReference({ source: 'antigravity', modelId: 'gemini-pro-orchestrator' }), { source: 'antigravity', modelId: 'gemini-4-carbon-high' });
      assert.deepEqual(modelReference({ source: 'antigravity', modelId: 'gemini-pro-orchestrator-argon' }), { source: 'antigravity', modelId: 'gemini-4-argon-high' });
      assert.deepEqual(modelReference({ source: 'antigravity', modelId: 'gemini-flash-worker-agy' }), { source: 'antigravity', modelId: 'gemini-4-hydrogen-xhigh' });
      assert.throws(() => modelReference({ source: 'antigravity', modelId: 'gemini-pro-orchestrator-unmapped' }));

      await f.service.setModel({ sessionId: 'alias-pick', source: 'antigravity', mode: 'antigravity:gemini-pro-orchestrator' });
      assert.equal(readSessionModel('alias-pick', f.root).mode, 'antigravity:gemini-4-carbon-high');
      await f.service.setModel({ sessionId: 'disabled-pick', source: 'antigravity', mode: 'antigravity:gemini-4-carbon-disabled' });
      assert.equal(readSessionModel('disabled-pick', f.root).mode, 'antigravity:gemini-4-carbon-high');

      // A startup migration without a live account catalog cannot resolve placeholders.
      const disabledRoot = await mkdtemp(join(tmpdir(), 'klaus-antigravity-disabled-migrate-'));
      try {
        readSessionModel('seeded-disabled', disabledRoot);
        withSettingsDb(disabledRoot, db => {
          db.prepare('DELETE FROM settings WHERE key = ?').run('migrated.antigravity_harness_models_v1');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('composer.last_model:antigravity', 'antigravity:gemini-4-carbon-disabled');
          db.prepare("UPDATE session_main_models SET mode = 'antigravity:gemini-4-carbon-disabled', source = 'antigravity' WHERE session_id = 'seeded-disabled'").run();
        });
        assert.equal(readSessionModel('seeded-disabled', disabledRoot).mode, 'antigravity:gemini-4-carbon-disabled');
        assert.equal(kvGet('composer.last_model:antigravity', disabledRoot), 'antigravity:gemini-4-carbon-disabled');
      } finally {
        await rm(disabledRoot, { recursive: true, force: true });
      }

      // Seed a legacy pre-migration database containing stored harness aliases across every preference slot.
      const legacyRoot = await mkdtemp(join(tmpdir(), 'klaus-antigravity-migrate-'));
      try {
        readSessionModel('seeded-carbon', legacyRoot);
        withSettingsDb(legacyRoot, db => {
          db.prepare('DELETE FROM settings WHERE key = ?').run('migrated.antigravity_harness_models_v1');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('composer.main_model', 'antigravity:gemini-pro-orchestrator');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('composer.last_model:antigravity', 'antigravity:gemini-pro-orchestrator-argon');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('advisor.model', 'antigravity:gemini-pro-orchestrator');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('orchestrator.model', 'antigravity:gemini-pro-orchestrator-argon');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('feature_models.title', 'antigravity:gemini-flash-worker-agy');
          db.prepare("INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .run('model_tiers:global', JSON.stringify({
              version: 1, revision: 2,
              high: { source: 'antigravity', modelId: 'gemini-pro-orchestrator' },
              medium: { source: 'antigravity', modelId: 'gemini-pro-orchestrator-argon' },
              low: { source: 'antigravity', modelId: 'gemini-flash-worker-agy' },
            }));
          db.prepare("UPDATE session_main_models SET mode = 'antigravity:gemini-pro-orchestrator', source = 'antigravity' WHERE session_id = 'seeded-carbon'").run();
        });
        kvSet('advisor.enabled', '1', legacyRoot);

        assert.equal(readSessionModel('seeded-carbon', legacyRoot).mode, 'antigravity:gemini-4-carbon-high');
        assert.equal(readSessionModel('', legacyRoot).mode, 'antigravity:gemini-4-carbon-high');
        assert.equal(kvGet('composer.last_model:antigravity', legacyRoot), 'antigravity:gemini-4-argon-high');
        const migratedTiers = readModelTierMapping(legacyRoot);
        assert.deepEqual(migratedTiers.high, { source: 'antigravity', modelId: 'gemini-4-carbon-high' });
        assert.deepEqual(migratedTiers.medium, { source: 'antigravity', modelId: 'gemini-4-argon-high' });
        assert.deepEqual(migratedTiers.low, { source: 'antigravity', modelId: 'gemini-4-hydrogen-xhigh' });
        const features = new ModelFeatureSettings(legacyRoot);
        assert.deepEqual(features.getAdvisorTarget(), { type: 'source', source: 'antigravity', modelId: 'gemini-4-carbon-high' });
        assert.deepEqual(features.getOrchestratorTarget(), { type: 'source', source: 'antigravity', modelId: 'gemini-4-argon-high' });
        assert.deepEqual(features.getFeatureTargets().title, { type: 'source', source: 'antigravity', modelId: 'gemini-4-hydrogen-xhigh' });
      } finally {
        await rm(legacyRoot, { recursive: true, force: true });
      }
    } finally { await f.close(); }
  });

  h.test('in-session reasoning picks carry into new conversations and survive source switches and account re-login', async () => {
    const f = await fixture();
    try {
      f.entries.push(
        { key: 'gemini-4-carbon-low', display_name: 'Gemini 4 Carbon (Low)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 1, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-carbon-medium', display_name: 'Gemini 4 Carbon (Medium)', isDefault: true, inRecommendedSort: true, providerMetadata: { thinkingLevel: 2, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-carbon-high', display_name: 'Gemini 4 Carbon (High)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 3, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
      );
      setSessionModel('existing-other', 'antigravity:gemini-4-carbon-low', 'antigravity', f.root, { thinkingLevel: 'low' });
      setSessionModel('active', 'antigravity:gemini-4-carbon-medium', 'antigravity', f.root, { thinkingLevel: 'medium' });

      // Adjust reasoning inside an existing conversation, then immediately start a new conversation.
      await f.service.setThinking({ sessionId: 'active', level: 'high' });
      assert.equal(readSessionModel('active', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.equal(readSessionModel('new-chat-1', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.deepEqual(await f.service.getThinking('new-chat-1'), { level: 'high' });
      assert.equal(readSessionModel('existing-other', f.root).mode, 'antigravity:gemini-4-carbon-low');
      assert.deepEqual(await f.service.getThinking('existing-other'), { level: 'low' });

      // Re-login or local account import while already on Antigravity must not reset model or reasoning.
      await f.service.setModel({ sessionId: 'active', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('active', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.equal(readSessionModel('', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.deepEqual(await f.service.getThinking('new-chat-2'), { level: 'high' });
      assert.equal(kvGet('composer.last_model:antigravity', f.root), 'antigravity:gemini-4-carbon-high');
      assert.equal(kvGet('composer.last_thinking_level:antigravity', f.root), 'high');

      // Switch to another source and back: Antigravity restores both Gemini 4 Carbon and High.
      await f.service.setModel({ sessionId: 'active', source: 'codex', mode: 'codex:gpt-5.3-codex', thinkingLevel: 'low' });
      assert.equal(readSessionModel('active', f.root).mode, 'codex:gpt-5.3-codex');
      assert.deepEqual(await f.service.getThinking('active'), { level: 'low' });
      await f.service.setModel({ sessionId: 'active', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('active', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.deepEqual(await f.service.getThinking('active'), { level: 'high' });
      assert.equal(readSessionModel('new-chat-3', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.deepEqual(await f.service.getThinking('new-chat-3'), { level: 'high' });

      // Switch to another Antigravity family mid-session and back: Carbon restores High instead of its Medium catalog default.
      await f.service.setModel({ sessionId: 'active', source: 'antigravity', mode: 'antigravity:gemini-4-argon-medium' });
      assert.equal(readSessionModel('active', f.root).mode, 'antigravity:gemini-4-argon-medium');
      assert.deepEqual(await f.service.getThinking('active'), { level: 'medium' });
      await f.service.setModel({ sessionId: 'active', source: 'antigravity', mode: 'antigravity:gemini-4-carbon-medium' });
      assert.equal(readSessionModel('active', f.root).mode, 'antigravity:gemini-4-carbon-high');
      assert.deepEqual(await f.service.getThinking('active'), { level: 'high' });

      // Another existing conversation switching away and back restores its own Low choice on Carbon.
      await f.service.setModel({ sessionId: 'existing-other', source: 'antigravity', mode: 'antigravity:gemini-4-argon-medium', updateDefaults: false });
      await f.service.setModel({ sessionId: 'existing-other', source: 'antigravity', mode: 'antigravity:gemini-4-carbon-medium', updateDefaults: false });
      assert.equal(readSessionModel('existing-other', f.root).mode, 'antigravity:gemini-4-carbon-low');
      assert.deepEqual(await f.service.getThinking('existing-other'), { level: 'low' });

      // Re-login while a baseline catalog temporarily lacks a live-only selection keeps the active selection intact.
      f.reply.catalogBaseline = true;
      setSessionModel('live-chat', 'antigravity:live-only-high', 'antigravity', f.root, { thinkingLevel: 'high' });
      await f.service.setModel({ sessionId: 'live-chat', source: 'antigravity', mode: 'auto' });
      assert.equal(readSessionModel('live-chat', f.root).mode, 'antigravity:live-only-high');
      assert.equal(readSessionThinkingLevel('live-chat', f.root), 'high');
      delete f.reply.catalogBaseline;
    } finally { await f.close(); }
  });

  h.test('service groupedModels exposes dynamic families and preserves Hydrogen High and XHigh beside tiered routes', async () => {
    const f = await fixture();
    try {
      const vector = JSON.parse(await readFile(join(__dirname, '../../contracts/vectors/antigravity-model-variants.json'), 'utf8'));
      const { groupedModels, hydrogenEfforts, hydrogenTieredDuplicates, boronEntries } = vector.serviceGrouping;
      f.reply.groupedModels = groupedModels;
      f.entries.push(
        { key: 'gemini-4-hydrogen-low', display_name: 'Gemini 4 Hydrogen (Low)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 1, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-hydrogen-medium', display_name: 'Gemini 4 Hydrogen (Medium)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 2, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-hydrogen-high', display_name: 'Gemini 4 Hydrogen (High)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 3, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        { key: 'gemini-4-hydrogen-xhigh', display_name: 'Gemini 4 Hydrogen (XHigh)', inRecommendedSort: true, providerMetadata: { thinkingLevel: 100, supportsThinking: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' }, capabilities: {} },
        ...hydrogenTieredDuplicates,
        ...boronEntries,
      );

      const rows = (await f.service.options('antigravity')).map(object);
      const hydrogen = object(rows.find(row => row.label === 'Gemini 4 Hydrogen' && Array.isArray(row.antigravityVariants)));
      assert.equal(hydrogen.value, 'antigravity:gemini-4-hydrogen-medium');
      assert.deepEqual(hydrogen.supportedThinkingLevels, hydrogenEfforts);

      const boron = object(rows.find(row => row.label === 'Gemini 5 Boron' && Array.isArray(row.antigravityVariants)));
      assert.equal(boron.value, 'antigravity:gemini-5-boron-high');
      assert.deepEqual(boron.supportedThinkingLevels, ['low', 'high', 'xhigh']);

      await f.service.setModel({ sessionId: 'hydrogen-chat', source: 'antigravity', mode: 'antigravity:gemini-4-hydrogen-medium' });
      for (const level of hydrogenEfforts as string[]) {
        await f.service.setThinking({ sessionId: 'hydrogen-chat', level });
        assert.equal(readSessionModel('hydrogen-chat', f.root).mode, `antigravity:gemini-4-hydrogen-${level}`);
        assert.equal(readSessionThinkingLevel('hydrogen-chat', f.root), level);
      }

      const built = await buildSessionInitAsync({ rendererId: 'hydrogen-chat', cwd: f.root, configRoot: f.root }, { configRoot: f.root, request: f.request });
      assert(built.ok);
      assert.equal(built.selection, 'antigravity:gemini-4-hydrogen-xhigh');
      assert.equal(object(built.init.config).effort, 'xhigh');

      await f.service.setModel({ sessionId: 'boron-chat', source: 'antigravity', mode: 'antigravity:gemini-5-boron-high' });
      const boronBuilt = await buildSessionInitAsync({ rendererId: 'boron-chat', cwd: f.root, configRoot: f.root }, { configRoot: f.root, request: f.request });
      assert(boronBuilt.ok);
      assert.equal(object(boronBuilt.init.config).effort, 'high');
    } finally { await f.close(); }
  });
}
