import { I18N } from './index'

export const MCP_CONNECTOR_MESSAGES: Record<string, [string, string]> = {
  mcp_secret_saved_badge: ['Encrypted', '已加密保存'],
  mcp_secret_cleared_badge: ['Will clear on save', '保存后将清空'],
  mcp_secret_saved_placeholder: [
    'Encrypted · Leave blank to keep or type to replace',
    '已加密保存，留空保持不变；输入新值可更新',
  ],
  mcp_secret_cleared_placeholder: [
    'Cleared — enter a new value to save again',
    '已清空，输入新值可重新保存',
  ],
  mcp_secret_clear_btn: ['Clear', '清空'],
  mcp_secret_undo_clear_btn: ['Keep saved', '恢复保留'],
  mcp_secret_mode_secret: ['Encrypted', '加密'],
  mcp_secret_mode_plain: ['Plain', '普通'],
  mcp_secret_toggle_mode_aria: ['Toggle encrypted storage for {key}', '切换加密存储模式：{key}'],
  mcp_update_credentials_toggle: ['Update saved credentials', '更新已保存凭据'],
  mcp_update_credentials_hide: ['Hide credential fields', '收起凭据设置'],
  mcp_save_credentials_cta: ['Save credentials', '保存凭据'],
  mcp_credentials_updated_toast: ['Credentials updated', '凭据已更新'],
}

for (const [key, [en, zh]] of Object.entries(MCP_CONNECTOR_MESSAGES)) {
  I18N.en[key] = en
  I18N.zh[key] = zh
}
