export const cronEn: Record<string, string> = {
  cron_run_session_busy: 'The reused conversation is busy. Try again after it finishes.',
  cron_form_reuse_session: 'Conversation',
  cron_form_reuse_session_toggle: 'Reuse the same conversation',
  cron_form_reuse_session_hint: 'Off: each run starts a new conversation. On: runs continue in one conversation and keep earlier context. If it is deleted or archived, a new one starts automatically.',
  cron_detail_reuse_session: 'Same conversation',
}

export const cronZh: Record<string, string> = {
  cron_run_session_busy: '该任务沿用的会话正在回复中，请稍后再试',
  cron_form_reuse_session: '会话',
  cron_form_reuse_session_toggle: '沿用同一会话',
  cron_form_reuse_session_hint: '关：每次运行新建会话。开：在同一个会话里续跑并保留历史上下文；如果该会话被删除或归档，会自动新建。',
  cron_detail_reuse_session: '沿用同一会话',
}
