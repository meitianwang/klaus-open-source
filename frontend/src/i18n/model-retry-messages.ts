import { I18N } from './messages'

export const modelRetryEn = {
  feature_models_load_failed_retry: 'Could not load auxiliary task model settings.',
  model_catalog_source_error: 'Could not load models for this source. Retry to refresh.',
  model_catalog_retrying: 'Retrying…',
  bots_worker_model_load_failed: 'Could not load available models. Retry to refresh.',
  bots_worker_model_source_error: 'Could not fetch models from this source. Retry to refresh.',
} as const

export const modelRetryZh = {
  feature_models_load_failed_retry: '辅助任务模型设置加载失败。',
  model_catalog_source_error: '该模型来源目录加载失败或超时，请重试刷新。',
  model_catalog_retrying: '正在重试…',
  bots_worker_model_load_failed: '可选模型列表加载失败，请重试。',
  bots_worker_model_source_error: '该模型来源目录拉取失败或超时，请重试。',
} as const

export type ModelRetryMessageKey = keyof typeof modelRetryEn

let registered = false

export function registerModelRetryMessages(): void {
  if (registered) return
  Object.assign(I18N.en, modelRetryEn)
  Object.assign(I18N.zh, modelRetryZh)
  registered = true
}

export function modelRetryText(key: ModelRetryMessageKey): string {
  registerModelRetryMessages()
  const win = typeof window !== 'undefined' ? (window as { currentLang?: string; tt?: (k: string) => string }) : undefined
  const isZh = win?.currentLang === 'zh'
  const translated = typeof win?.tt === 'function' ? win.tt(key) : ''
  if (translated && translated !== key) return translated
  return isZh ? modelRetryZh[key] : modelRetryEn[key]
}

registerModelRetryMessages()
