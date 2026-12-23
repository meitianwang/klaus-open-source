// These actions require an explicit decision even under automatic grants.
export const DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER: Readonly<Record<string, readonly string[]>> = {
  'dingtalk-docs': [
    'mcp__dingtalk-docs__create_event',
    'mcp__dingtalk-docs__update_event',
    'mcp__dingtalk-docs__delete_event',
  ],
  'wecom-docs': [
    'mcp__wecom-docs__create_document',
    'mcp__wecom-docs__append_document',
    'mcp__wecom-docs__overwrite_document',
    'mcp__wecom-docs__create_schedule',
    'mcp__wecom-docs__update_schedule',
    'mcp__wecom-docs__cancel_schedule',
  ],
  email: ['mcp__email__send_message', 'mcp__email__delete_message'],
  'klaus-macos-mail': [
    'mcp__klaus-macos-mail__send_message',
    'mcp__klaus-macos-mail__delete_message',
  ],
  'klaus-macos-messages': [
    'mcp__klaus-macos-messages__send_message',
  ],
  'klaus-macos-finder': [
    'mcp__klaus-macos-finder__move_to_trash',
  ],
  'klaus-macos-reminders': [
    'mcp__klaus-macos-reminders__delete_reminder',
    'mcp__klaus-macos-reminders__delete_reminder_list',
  ],
  'klaus-macos-calendar': [
    'mcp__klaus-macos-calendar__delete_event',
  ],
  'klaus-macos-notes': [
    'mcp__klaus-macos-notes__delete_note',
    'mcp__klaus-macos-notes__delete_folder',
  ],
  'klaus-macos-contacts': [
    'mcp__klaus-macos-contacts__delete_contact',
  ],
  'google-gmail': [
    'mcp__google-gmail__gmail_send_message',
  ],
  'google-calendar': [
    'mcp__google-calendar__calendar_delete_event',
  ],
  'slack': [
    'mcp__slack__slack_post_message',
    'mcp__slack__slack_reply_to_thread',
  ],
};

const protectedTools = new Set(Object.values(DEFAULT_CONNECTOR_ASK_TOOLS_BY_SERVER).flat());

export const requiresConfirmation = (toolName?: string): boolean => protectedTools.has(toolName?.toLowerCase() ?? '');
