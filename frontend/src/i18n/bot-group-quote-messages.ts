// Standalone i18n-ext dictionary for Bot group quote-to-chat UI.
// Kept out of messages-en.ts / messages-zh.ts so core dictionary chunks stay below budget.

export const BOT_GROUP_QUOTE_EN = {
  quote_add_to_chat: 'Add to Chat',
  quote_btn: 'Quote',
  quote_speaker_you: 'You',
  quote_remove_aria: 'Remove quote',
  quote_view_full_aria: 'Expand full quoted message',
  quote_collapse_aria: 'Collapse quoted message',
  quote_from_speaker: 'Quoted from {name}',
  quote_limit_reached: 'Up to {max} quotes can be attached to one message.',
} as const

export const BOT_GROUP_QUOTE_ZH: Record<keyof typeof BOT_GROUP_QUOTE_EN, string> = {
  quote_add_to_chat: '添加到对话',
  quote_btn: '引用',
  quote_speaker_you: '你',
  quote_remove_aria: '移除引用',
  quote_view_full_aria: '展开查看完整引用内容',
  quote_collapse_aria: '收起引用内容',
  quote_from_speaker: '引用自 {name}',
  quote_limit_reached: '每条消息最多可添加 {max} 条引用。',
}

export type BotGroupQuoteMessageKey = keyof typeof BOT_GROUP_QUOTE_EN

export function botGroupQuoteText(key: BotGroupQuoteMessageKey, lang?: 'en' | 'zh'): string {
  const resolvedLang = lang ?? (typeof window !== 'undefined' && (window as any).currentLang === 'zh' ? 'zh' : 'en')
  return resolvedLang === 'zh' ? BOT_GROUP_QUOTE_ZH[key] : BOT_GROUP_QUOTE_EN[key]
}
