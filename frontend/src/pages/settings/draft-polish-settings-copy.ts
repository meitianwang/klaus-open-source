export type DraftPolishSettingsLang = 'en' | 'zh'

const COPY = {
  zh: {
    editorPolishModelLabel: '草稿与语音润色模型',
    editorPolishModelDesc: '与语音转写润色共用，留空跟随当前对话主模型',
    voicePolishSharedDesc: '同时用于聊天输入框的一键润色草稿',
  },
  en: {
    editorPolishModelLabel: 'Draft & voice polish model',
    editorPolishModelDesc: 'Shared with speech transcript refinement. Leave empty to follow the current chat model.',
    voicePolishSharedDesc: 'Also used for one-click draft polishing in the chat composer.',
  },
} as const

export type DraftPolishSettingsCopyKey = keyof typeof COPY.en

export function draftPolishSettingsText(
  key: DraftPolishSettingsCopyKey,
  lang?: string,
): string {
  const active: DraftPolishSettingsLang = (lang ?? (typeof window !== 'undefined' ? (window as { currentLang?: string }).currentLang : undefined)) === 'zh'
    ? 'zh'
    : 'en'
  return COPY[active][key]
}
