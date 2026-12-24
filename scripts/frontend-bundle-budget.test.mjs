import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FRONTEND_ANY_CHUNK_SOFT_LIMIT_BYTES,
  FRONTEND_CHUNK_HARD_LIMIT_BYTES,
  FRONTEND_OWN_CHUNK_SOFT_LIMIT_BYTES,
  assertFrontendChunkBudget,
  isVendorChunkFileName,
} from './frontend-bundle-budget.mjs';

function makeChunk(fileName, bytes) {
  return { type: 'chunk', fileName, code: 'a'.repeat(bytes) };
}

test('isVendorChunkFileName distinguishes vendor chunks from first-party code', () => {
  assert.equal(isVendorChunkFileName('assets/vendor-BhJcG2jr.js'), true);
  assert.equal(isVendorChunkFileName('assets/model3d-3d-abc123.js'), true);
  assert.equal(isVendorChunkFileName('assets/desktop-abc123.js'), false);
  assert.equal(isVendorChunkFileName('assets/i18n-core-en-abc123.js'), false);
  assert.equal(isVendorChunkFileName('assets/chat-modals-abc123.js'), false);
});

test('chunks below soft thresholds pass with zero warnings', () => {
  const logged = [];
  const result = assertFrontendChunkBudget(
    {
      'assets/desktop-a.js': makeChunk('assets/desktop-a.js', 350_000),
      'assets/vendor-a.js': makeChunk('assets/vendor-a.js', 410_000),
      'assets/style.css': { type: 'asset', fileName: 'assets/style.css' },
    },
    { warn: msg => logged.push(msg) },
  );

  assert.equal(result.chunks, 2);
  assert.equal(result.largest, 410_000);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(logged, []);
});

test('first-party chunk over 380 kB emits soft warning without throwing', () => {
  const logged = [];
  const bytes = FRONTEND_OWN_CHUNK_SOFT_LIMIT_BYTES + 12_000;
  const result = assertFrontendChunkBudget(
    {
      'assets/desktop-main.js': makeChunk('assets/desktop-main.js', bytes),
    },
    { warn: msg => logged.push(msg) },
  );

  assert.equal(result.largest, bytes);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.warnings[0], {
    fileName: 'assets/desktop-main.js',
    bytes,
    threshold: FRONTEND_OWN_CHUNK_SOFT_LIMIT_BYTES,
    scope: 'own',
  });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /assets\/desktop-main\.js/);
  assert.match(logged[0], /first-party soft threshold/);
});

test('vendor chunk over 420 kB emits generic chunk soft warning without throwing', () => {
  const logged = [];
  const bytes = FRONTEND_ANY_CHUNK_SOFT_LIMIT_BYTES + 16_109;
  const result = assertFrontendChunkBudget(
    {
      'assets/vendor-graph.js': makeChunk('assets/vendor-graph.js', bytes),
    },
    { warn: msg => logged.push(msg) },
  );

  assert.equal(result.largest, bytes);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.warnings[0], {
    fileName: 'assets/vendor-graph.js',
    bytes,
    threshold: FRONTEND_ANY_CHUNK_SOFT_LIMIT_BYTES,
    scope: 'any',
  });
  assert.equal(logged.length, 1);
  assert.match(logged[0], /assets\/vendor-graph\.js/);
  assert.match(logged[0], /chunk soft threshold/);
});

test('chunk over 500 kB still throws the hard budget error', () => {
  const logged = [];
  assert.throws(
    () => assertFrontendChunkBudget(
      {
        'assets/desktop-oversized.js': makeChunk('assets/desktop-oversized.js', FRONTEND_CHUNK_HARD_LIMIT_BYTES + 1),
      },
      { warn: msg => logged.push(msg) },
    ),
    /Renderer JavaScript exceeds the 500 kB chunk budget: assets\/desktop-oversized\.js \(500001 bytes\)/,
  );
  assert.deepEqual(logged, []);
});
