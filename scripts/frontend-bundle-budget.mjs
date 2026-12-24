import { readFileSync } from 'node:fs';

const { rendererJavaScriptBudgetBytes: limit } = JSON.parse(readFileSync(
  new URL('../contracts/vectors/editor-resource-loading.json', import.meta.url), 'utf8',
));

export const FRONTEND_CHUNK_HARD_LIMIT_BYTES = limit;
export const FRONTEND_OWN_CHUNK_SOFT_LIMIT_BYTES = 380_000;
export const FRONTEND_ANY_CHUNK_SOFT_LIMIT_BYTES = 420_000;

/** @typedef {{ type: string, fileName: string, code?: string }} BundleEntry */
/** @typedef {{ fileName: string, bytes: number, threshold: number, scope: 'own' | 'any' }} ChunkBudgetWarning */
/** @typedef {{ warn?: (message: string) => void, ownSoftLimitBytes?: number, anySoftLimitBytes?: number }} ChunkBudgetOptions */

/**
 * Third-party bundles are routed to the `vendor` group (or `model3d-3d` when
 * carrying WebGL libraries); everything else is first-party renderer code.
 * @param {string} fileName
 */
export function isVendorChunkFileName(fileName) {
  return /(?:^|[\\/])(?:vendor|model3d-3d)(?:[-.]|$)/.test(fileName);
}

/**
 * Keep renderer JavaScript within the build's default 500 kB chunk budget.
 * Large language data, binary resources and dedicated workers must be loaded
 * through their actual resource boundaries rather than compiled into the UI.
 * Emits non-fatal soft-threshold warnings when a chunk approaches the ceiling
 * so regressions are surfaced before they trip the hard 500 kB error.
 * @param {Record<string, BundleEntry>} bundle
 * @param {ChunkBudgetOptions} [options]
 */
export function assertFrontendChunkBudget(bundle, options = {}) {
  const ownSoftLimit = options.ownSoftLimitBytes ?? FRONTEND_OWN_CHUNK_SOFT_LIMIT_BYTES;
  const anySoftLimit = options.anySoftLimitBytes ?? FRONTEND_ANY_CHUNK_SOFT_LIMIT_BYTES;
  const warn = options.warn ?? ((message) => console.warn(message));

  const chunks = Object.values(bundle).filter(entry => entry.type === 'chunk');
  const measured = chunks.map(chunk => ({
    fileName: chunk.fileName,
    bytes: Buffer.byteLength(chunk.code ?? '', 'utf8'),
  }));
  const oversized = measured.filter(chunk => chunk.bytes > limit);
  if (oversized.length) {
    throw new Error('Renderer JavaScript exceeds the 500 kB chunk budget: '
      + oversized.map(chunk => `${chunk.fileName} (${chunk.bytes} bytes)`).join(', '));
  }

  /** @type {ChunkBudgetWarning[]} */
  const warnings = [];
  for (const chunk of measured) {
    const isVendor = isVendorChunkFileName(chunk.fileName);
    if (!isVendor && chunk.bytes > ownSoftLimit) {
      warnings.push({ fileName: chunk.fileName, bytes: chunk.bytes, threshold: ownSoftLimit, scope: 'own' });
    } else if (chunk.bytes > anySoftLimit) {
      warnings.push({ fileName: chunk.fileName, bytes: chunk.bytes, threshold: anySoftLimit, scope: 'any' });
    }
  }
  warnings.sort((a, b) => b.bytes - a.bytes);

  if (warnings.length) {
    const summary = warnings
      .map(item => `${item.fileName} (${item.bytes} bytes > ${item.threshold} bytes ${item.scope === 'own' ? 'first-party' : 'chunk'} soft threshold; ${limit - item.bytes} bytes below ${limit} bytes hard limit)`)
      .join(', ');
    warn(`[frontend-bundle-budget] Soft chunk threshold warning: ${summary}`);
  }

  return {
    chunks: chunks.length,
    largest: Math.max(0, ...measured.map(chunk => chunk.bytes)),
    warnings,
  };
}
