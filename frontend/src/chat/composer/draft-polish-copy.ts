export const DRAFT_POLISH_COPY = {
  en: {
    draft_polish_action: 'Polish draft',
    draft_polish_cancel: 'Cancel polishing',
    draft_polish_done: 'Draft polished',
    draft_polish_undo: 'Restore original',
    draft_polish_dismiss: 'Dismiss',
    draft_polish_empty: 'Write a draft first before polishing.',
    draft_polish_busy: 'Wait until voice input finishes before polishing.',
    draft_polish_too_long: 'This draft is too long to polish at once. Your draft is unchanged.',
    draft_polish_no_change: 'Your draft is already clear — no changes needed.',
    draft_polish_engine_unavailable: 'The model service isn’t ready yet. Your draft is unchanged.',
    draft_polish_model_unavailable: 'No available model for polishing right now. Check your model settings — your draft is unchanged.',
    draft_polish_model_auth_failed: 'The polish model’s sign-in expired or its quota is exhausted. Check your model or editor polish settings — your draft is unchanged.',
    draft_polish_rate_limited: 'The polish model is rate-limited or busy right now. Try again shortly — your draft is unchanged.',
    draft_polish_timeout: 'Polishing timed out. Your draft is unchanged.',
    draft_polish_tokens_changed: 'Polishing skipped because inline references could not be preserved. Your draft is unchanged.',
    draft_polish_invalid_response: 'Couldn’t get a usable result. Your draft is unchanged.',
    draft_polish_failed: 'Polishing failed right now. Your draft is unchanged.',
  },
  zh: {
    draft_polish_action: '润色草稿',
    draft_polish_cancel: '取消润色',
    draft_polish_done: '草稿已润色',
    draft_polish_undo: '恢复原稿',
    draft_polish_dismiss: '关闭',
    draft_polish_empty: '先输入一些草稿内容再润色。',
    draft_polish_busy: '请等待语音输入完成后再润色草稿。',
    draft_polish_too_long: '草稿过长，暂不支持一次润色；原稿已保留。',
    draft_polish_no_change: '草稿已经很清晰，无需改动。',
    draft_polish_engine_unavailable: '模型服务尚未就绪，原稿已保留。',
    draft_polish_model_unavailable: '当前没有可用于润色的模型，请检查模型设置；原稿已保留。',
    draft_polish_model_auth_failed: '所选润色模型登录已失效或额度不足，请在模型或编辑器润色设置中更换模型；原稿已保留。',
    draft_polish_rate_limited: '润色模型请求过于频繁或服务繁忙，请稍后再试；原稿已保留。',
    draft_polish_timeout: '润色超时，原稿已保留。',
    draft_polish_tokens_changed: '润色结果未能完整保留原有引用，已跳过替换并保留原稿。',
    draft_polish_invalid_response: '未能生成可用结果，原稿已保留。',
    draft_polish_failed: '润色失败，原稿已保留。',
  },
} as const

export type DraftPolishCopyKey = keyof typeof DRAFT_POLISH_COPY.en

export function draftPolishText(key: string, lang?: string): string {
  const active = lang === 'zh' ? 'zh' : 'en'
  const dict = DRAFT_POLISH_COPY[active] as Record<string, string>
  const fallback = DRAFT_POLISH_COPY.en as Record<string, string>
  return dict[key] ?? fallback[key] ?? key
}
