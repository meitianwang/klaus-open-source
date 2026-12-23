import { I18N } from './index'

export const MCP_CONNECTOR_MESSAGES: Record<string, [string, string]> = {
  dingtalk_operator: ['Your DingTalk identity', '本人钉钉身份'],
  dingtalk_replace_identity: ['Replace identity (optional)', '更换本人身份（可选）'],
  dingtalk_identity_type: ['Identifier type for new input', '本次输入的身份类型'],
  dingtalk_unionId: ['unionId · No directory lookup', 'unionId（免查通讯录）'],
  dingtalk_userId: ['UserId', '员工 UserId'],
  dingtalk_mobile: ['Mobile number', '手机号'],
  dingtalk_operator_hint: ['Enter the selected ID or mobile number', '填写所选类型的 ID 或手机号'],
  dingtalk_client_id: ['Client ID', '应用 ID（Client ID）'],
  dingtalk_client_secret: ['Client Secret', '应用密钥（Client Secret）'],
  dingtalk_client_id_hint: ['Optional with DingTalk chat', '已配置钉钉聊天通道可留空'],
  dingtalk_client_secret_hint: ['Enter the matching secret if using a separate app', '使用独立应用时填写对应密钥'],
  dingtalk_credentials_guide: [
    'Leave both app fields blank on setup to use DingTalk chat. To use another app, fill in both. Clear both saved fields to switch back.',
    '首次配置时，两个应用字段留空即可复用钉钉聊天通道。使用独立应用请同时填写两项。清空两项已保存的凭据可切回复用。',
  ],
  dingtalk_permissions: ['Required app permissions', '应用所需权限'],
  dingtalk_permissions_guide: [
    'Ask an admin to grant Calendar.Event.Read and Calendar.Event.Write for events, Wiki.Workspace.Read and Wiki.Node.Read for browsing, Storage.File.Read for document blocks and Document.WorkspaceDocument.Read to open document links. UserId needs qyapi_get_member. Mobile lookup also needs qyapi_get_member_by_mobile. Republish the app after changes.',
    '请管理员在钉钉开放平台开通日程读写 Calendar.Event.Read 和 Calendar.Event.Write、知识库浏览 Wiki.Workspace.Read 和 Wiki.Node.Read、文档块读取 Storage.File.Read。通过链接读文档还需 Document.WorkspaceDocument.Read。用 UserId 需开通 qyapi_get_member，用手机号还需 qyapi_get_member_by_mobile。修改后请重新发布应用。',
  ],
  wecom_bot_id: ['Bot ID', '机器人 ID（Bot ID）'],
  wecom_bot_secret: ['Secret', '机器人密钥（Secret）'],
  wecom_bot_id_hint: ['Enter the smart bot ID', '填写智能机器人的 Bot ID'],
  wecom_bot_secret_hint: ['Enter the matching Secret', '填写对应的 Secret'],
  wecom_bot_guide: [
    'Grant the bot Docs and Calendar access in WeCom. It can edit documents it created or members shared for editing. Chat history is unavailable.',
    '请在企业微信的智能机器人设置中授权文档和日程。仅可编辑机器人创建或成员已共享并允许编辑的在线文档。无法读取聊天记录。',
  ],
  email_address: ['Email address', '邮箱地址'],
  email_auth_code: ['App password', '授权码或应用专用密码'],
  email_auth_hint: ['Enter the code from your email settings', '在邮箱设置里获取授权码'],
  email_provider: ['Mail servers', '收发服务器'],
  email_provider_auto: ['Detect from email address', '根据邮箱地址自动识别'],
  email_provider_tencent: ['Tencent Business Email', '腾讯企业邮'],
  email_provider_aliyun: ['Alibaba Mail for Business', '阿里企业邮'],
  email_provider_custom: ['Custom servers', '自定义服务器'],
  email_imap_host: ['IMAP server', 'IMAP 收信服务器'],
  email_imap_port: ['IMAP port', 'IMAP 端口'],
  email_smtp_host: ['SMTP server', 'SMTP 发信服务器'],
  email_smtp_port: ['SMTP port', 'SMTP 端口'],
  email_auth_guide: [
    'Enable IMAP and SMTP in your mailbox settings. Use an app password for Gmail. For a company domain, choose your provider. Personal Outlook and Hotmail no longer support password sign-in for IMAP.',
    '先在邮箱设置里开启 IMAP 和 SMTP。Gmail 请用应用专用密码，公司域名请选企业邮服务商。个人 Outlook 和 Hotmail 已不支持用密码登录 IMAP。',
  ],
  email_tls_guide: ['Use TLS (993/465) or STARTTLS (143/587).', '默认使用 TLS（993/465），也支持 STARTTLS（143/587）。'],
  email_change_guide: ['Re-enter the app password if you change the address or servers.', '更改邮箱地址或收发服务器时，请重新输入授权码。'],
  mcp_secret_saved_badge: ['Encrypted', '已加密保存'],
  mcp_secret_cleared_badge: ['Will clear on save', '保存后将清空'],
  mcp_secret_saved_placeholder: [
    'Encrypted · Blank keeps it; type to replace',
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
