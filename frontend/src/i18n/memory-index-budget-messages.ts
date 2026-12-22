import {
  MAX_MEMORY_INDEX_KB,
  MAX_MEMORY_INDEX_LINES,
  formatMemoryIndexKilobytes,
  type MemoryIndexBudget,
} from '../../../contracts/memory-index-budget'
import { I18N, t } from './index'

export const MEMORY_INDEX_BUDGET_MESSAGES: Record<string, [string, string]> = {
  memory_index_budget_badge: ['Over limit', '超出上限'],
  memory_index_budget_title: [
    'MEMORY.md exceeds the startup loading limit',
    'MEMORY.md 超出新对话自动加载上限',
  ],
  memory_index_budget_named_title: [
    '{scope} · MEMORY.md exceeds the startup loading limit',
    '{scope} · MEMORY.md 超出新对话自动加载上限',
  ],
  memory_index_budget_metrics: [
    '{lines} / {maxLines} lines · {kb} / {maxKb} KB',
    '{lines} / {maxLines} 行 · {kb} / {maxKb} KB',
  ],
  memory_index_budget_lines_metric: [
    '{lines} / {maxLines} lines',
    '{lines} / {maxLines} 行',
  ],
  memory_index_budget_bytes_metric: [
    '{kb} / {maxKb} KB',
    '{kb} / {maxKb} KB',
  ],
  memory_index_budget_body: [
    'New chats only load the first 200 lines and 25 KB of MEMORY.md; anything beyond that is automatically truncated and will not take effect. Trim the index or move detailed notes into separate topic files.',
    '新对话只会加载 MEMORY.md 的前 200 行且不超过 25 KB，超出部分会被自动截断、不会生效。建议精简索引条目，或将详细内容拆入独立子文件。',
  ],
  memory_index_budget_open_file: [
    'View MEMORY.md',
    '查看 MEMORY.md',
  ],
}

for (const [key, [en, zh]] of Object.entries(MEMORY_INDEX_BUDGET_MESSAGES)) {
  I18N.en[key] = en
  I18N.zh[key] = zh
}

export function formatMemoryIndexBudgetMetrics(
  budget: MemoryIndexBudget,
  translate: (key: string) => string = t,
): string {
  return translate('memory_index_budget_metrics')
    .replace('{lines}', String(budget.lineCount))
    .replace('{maxLines}', String(MAX_MEMORY_INDEX_LINES))
    .replace('{kb}', formatMemoryIndexKilobytes(budget.byteCount))
    .replace('{maxKb}', String(MAX_MEMORY_INDEX_KB))
}

export function formatMemoryIndexBudgetCompactMeta(
  budget: MemoryIndexBudget,
  translate: (key: string) => string = t,
): string {
  const parts: string[] = []
  if (budget.lineExceeded) {
    parts.push(
      translate('memory_index_budget_lines_metric')
        .replace('{lines}', String(budget.lineCount))
        .replace('{maxLines}', String(MAX_MEMORY_INDEX_LINES)),
    )
  }
  if (budget.byteExceeded) {
    parts.push(
      translate('memory_index_budget_bytes_metric')
        .replace('{kb}', formatMemoryIndexKilobytes(budget.byteCount))
        .replace('{maxKb}', String(MAX_MEMORY_INDEX_KB)),
    )
  }
  return parts.join(' · ')
}

export function formatMemoryIndexBudgetPlainText(
  budget: MemoryIndexBudget,
  translate: (key: string) => string = t,
): string {
  return `${translate('memory_index_budget_title')} (${formatMemoryIndexBudgetMetrics(budget, translate)}) — ${translate('memory_index_budget_body')}`
}
