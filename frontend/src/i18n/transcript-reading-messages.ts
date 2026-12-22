import { I18N, t } from './index'

export const TRANSCRIPT_READING_MESSAGES: Record<string, [string, string]> = {
  scroll_to_top: ['Scroll to top', '回到顶部'],
  compaction_summary_tab_title: ['Compaction summary', '压缩摘要'],
  compaction_summary_panel_title: ['Context compaction summary', '上下文压缩摘要'],
  compaction_summary_open: ['View summary', '查看摘要'],
  compaction_summary_open_sidebar: ['Open in sidebar', '在侧栏打开'],
  compaction_summary_read_only: ['Read-only', '只读'],
  compaction_summary_trigger_auto: ['Auto-compacted', '自动压缩'],
  compaction_summary_trigger_manual: ['Manual compaction', '手动压缩'],
  compaction_summary_copy: ['Copy', '复制'],
  compaction_summary_copied: ['Copied', '已复制'],
  compaction_summary_loading: ['Loading compaction summary…', '正在读取压缩摘要…'],
  compaction_summary_empty_title: ['Summary unavailable', '暂无压缩摘要正文'],
  compaction_summary_empty_body: [
    'This historical compaction checkpoint does not include saved summary text. Your earlier conversation messages remain available in the transcript.',
    '这条历史压缩记录未保存摘要正文，原始对话记录仍完整保留在转录中。',
  ],
  compaction_summary_lines_meta: ['{lines} lines', '{lines} 行'],
}

export function ensureTranscriptReadingMessages(): void {
  for (const [key, [en, zh]] of Object.entries(TRANSCRIPT_READING_MESSAGES)) {
    I18N.en[key] = en
    I18N.zh[key] = zh
  }
}

ensureTranscriptReadingMessages()

export function translateTranscriptReading(key: string): string {
  ensureTranscriptReadingMessages()
  return t(key)
}
