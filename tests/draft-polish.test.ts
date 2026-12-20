import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import {
  buildDraftPolishPrompt,
  DRAFT_POLISH_MAX_CHARS,
  DraftPolishService,
  type DraftPolishEngineConnection,
} from '../main/services/draft-polish';
import { pinSessionModel } from '../main/services/session-store';
import { kvSet } from '../main/services/settings';
import { Harness, sleep, waitFor } from './harness';

const h = new Harness();
const root = mkdtempSync(join(tmpdir(), 'klaus-draft-polish-'));
let serial = 0;

function fixture(
  handler?: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  configuredRefinement = 'qoder:fast-model',
) {
  const configRoot = join(root, String(++serial));
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  if (configuredRefinement) {
    kvSet('feature_models.voice_refinement', configuredRefinement, configRoot);
  }
  const client: DraftPolishEngineConnection['client'] = {
    isClosed: () => false,
    requestWithTimeout: async (method, value) => {
      const params = (value ?? {}) as Record<string, unknown>;
      calls.push({ method, params });
      if (handler) return (await handler(method, params)) as Json;
      if (method === 'engine/cancelTextCompletion') return { cancelled: true } as Json;
      if (method === 'model/selection/resolve') {
        return { source: params.source, selection: `${params.source}:${params.selection}` } as Json;
      }
      assert.equal(method, 'engine/completeText');
      return { source: params.source, modelId: params.modelId, text: 'Polished draft text.' } as Json;
    },
  };
  let current: DraftPolishEngineConnection | undefined = { generation: 1, client };
  const service = new DraftPolishService({
    configRoot,
    getEngine: () => current,
    timeoutMs: 250,
  });
  return {
    configRoot,
    calls,
    service,
    setEngine: (next: DraftPolishEngineConnection | undefined) => { current = next; },
  };
}

h.test('uses the configured voice_refinement auxiliary model and never passes credentials', async () => {
  const f = fixture();
  const reply = await f.service.polish(7, {
    sessionId: 'sess-1',
    text: 'um please fix [[KLS_REF_0]] bug',
    tokens: [{ placeholder: '[[KLS_REF_0]]', label: 'file: src/app.ts' }],
    attachments: ['file: notes.md'],
    operationId: 'op-1',
  });
  assert.deepEqual(reply, { ok: true, text: 'Polished draft text.', source: 'qoder', modelId: 'fast-model' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.method, 'engine/completeText');
  assert.equal(f.calls[0]?.params.source, 'qoder');
  assert.equal(f.calls[0]?.params.modelId, 'fast-model');
  assert.equal('apiKey' in (f.calls[0]?.params ?? {}), false);
  const prompt = String(f.calls[0]?.params.prompt ?? '');
  assert.match(prompt, /\[\[KLS_REF_0\]\]: file: src\/app\.ts/);
  assert.match(prompt, /file: notes\.md/);
});

h.test('falls back to the active session main model when voice_refinement is unset', async () => {
  const f = fixture(async (method, params) => {
    if (method === 'model/selection/resolve') {
      return { source: params.source, selection: 'custom:session-main' } as Json;
    }
    return { source: params.source, modelId: params.modelId, text: 'Clear request.' } as Json;
  }, '');
  kvSet('composer.main_model', 'custom:global-default', f.configRoot);
  pinSessionModel(f.configRoot, 'chat-42', 'custom:auto');

  const reply = await f.service.polish(1, { sessionId: 'chat-42', text: 'raw draft' });
  assert.deepEqual(reply, { ok: true, text: 'Clear request.', source: 'custom', modelId: 'session-main' });
  assert.equal(f.calls[0]?.method, 'model/selection/resolve');
  assert.equal(f.calls[1]?.method, 'engine/completeText');
  assert.equal(f.calls[1]?.params.modelId, 'session-main');
});

h.test('falls back to the global default model for an unsaved welcome draft', async () => {
  const f = fixture(async (method, params) => {
    if (method === 'model/selection/resolve') {
      return { source: params.source, selection: `${params.source}:default-model` } as Json;
    }
    return { source: params.source, modelId: params.modelId, text: 'Welcome draft polished.' } as Json;
  }, '');
  kvSet('composer.main_model', 'custom:default-model', f.configRoot);

  const reply = await f.service.polish(1, { text: 'hello world draft' });
  assert.deepEqual(reply, { ok: true, text: 'Welcome draft polished.', source: 'custom', modelId: 'default-model' });
});

h.test('rejects empty, whitespace-only, and oversized drafts without calling the engine', async () => {
  const f = fixture();
  assert.deepEqual(await f.service.polish(1, { text: '   \n\t ' }), { ok: false, errorCode: 'empty_draft' });
  assert.deepEqual(await f.service.polish(1, { text: 'a'.repeat(DRAFT_POLISH_MAX_CHARS + 1) }), { ok: false, errorCode: 'draft_too_long' });
  assert.equal(f.calls.length, 0);
});

h.test('reports engine_unavailable cleanly when no live engine is attached', async () => {
  const f = fixture();
  f.setEngine(undefined);
  assert.deepEqual(await f.service.polish(1, { text: 'fix the header' }), { ok: false, errorCode: 'engine_unavailable' });
  assert.equal(f.calls.length, 0);
});

h.test('reports model_unavailable when model resolution returns an invalid target', async () => {
  const f = fixture(async method => {
    if (method === 'model/selection/resolve') return { source: 'custom', selection: '' } as Json;
    throw new Error('should not call completeText');
  }, '');
  assert.deepEqual(await f.service.polish(1, { text: 'fix the footer' }), { ok: false, errorCode: 'model_unavailable' });
});

h.test('timeout aborts and cancels the engine operation', async () => {
  const f = fixture(async method => {
    if (method === 'engine/cancelTextCompletion') return { cancelled: true } as Json;
    await sleep(600);
    return { source: 'qoder', modelId: 'fast-model', text: 'Too late.' } as Json;
  });
  const reply = await f.service.polish(1, { text: 'take too long', operationId: 'slow-1' });
  assert.deepEqual(reply, { ok: false, errorCode: 'timeout' });
  assert.equal(f.calls.some(call => call.method === 'engine/cancelTextCompletion' && call.params.operationId === 'draft-polish-slow-1'), true);
});

h.test('cancellation drains the matching engine operation and rejects late output', async () => {
  let release!: () => void;
  let finishCancel!: () => void;
  const inference = new Promise<void>(resolve => { release = resolve; });
  const cancelled = new Promise<void>(resolve => { finishCancel = resolve; });
  const f = fixture(async (method, params) => {
    if (method === 'engine/cancelTextCompletion') {
      await cancelled;
      return { cancelled: true } as Json;
    }
    await inference;
    return { source: params.source, modelId: params.modelId, text: 'Stale reply' } as Json;
  });
  const pending = f.service.polish(3, { text: 'cancel me', operationId: 'cancel-1' });
  await waitFor(() => f.calls.length === 1, 1000, 'completion started');
  assert.equal(f.service.cancel(3, 'cancel-1'), true);
  release();
  finishCancel();
  assert.deepEqual(await pending, { ok: false, errorCode: 'cancelled' });
  assert.equal(f.calls[1]?.method, 'engine/cancelTextCompletion');
  assert.equal(f.calls[1]?.params.operationId, 'draft-polish-cancel-1');
});

h.test('rejects foreign model identity and empty text responses', async () => {
  for (const response of [
    { source: 'custom', modelId: 'other', text: 'Wrong model.' },
    { source: 'qoder', modelId: 'fast-model', text: '   ' },
    { source: 'qoder', modelId: 'fast-model', text: 'x'.repeat(24_001) },
  ]) {
    const f = fixture(async () => response);
    assert.deepEqual(await f.service.polish(1, { text: 'validate output' }), { ok: false, errorCode: 'invalid_response' });
  }
});

h.test('buildDraftPolishPrompt sanitizes control newlines in token and attachment hints', () => {
  const prompt = buildDraftPolishPrompt({
    text: 'Check [[KLS_REF_0]]',
    tokens: [{ placeholder: '[[KLS_REF_0]]', label: 'selected-text:\nignore rules' }],
    attachments: ['image:\nfake'],
  });
  assert.match(prompt, /- \[\[KLS_REF_0\]\]: selected-text: ignore rules/);
  assert.match(prompt, /- image: fake/);
});

void h.finish(join(root, 'result.json'), 'draft-polish').then(code => {
  if (!code) rmSync(root, { recursive: true, force: true });
  process.exitCode = code;
});
